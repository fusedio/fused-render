// The workspace, the pure half (D1514, SPEC §56; WorkspaceHost.tsx is the
// React half): the host URL's `_tabs` / `_right` codec, which page a url names,
// the open rules, tab labels and the neighbour after a close.
//
// DOM-FREE AT IMPORT, so bun can test it: nothing here reads `window`,
// `location` or the router (router.ts reads `window` at module init).
//
// Every query edit is TEXTUAL, segment by segment, never a URLSearchParams
// round trip: that re-encodes every other param (`_layout=(…)` is not even
// URLSearchParams grammar, layout-codec D51), so a host URL would come back
// byte-different from the one it was built from and the mirror's "only when
// changed" guard would write on every sync.

import { siteLabel } from "@apps/explorer/lib/browser-entries";
import { rootedFsPath } from "@platform/lib/path-url";
import { firstPanelPane } from "@platform/lib/layout-codec";
import { PENDING_KEY_PREFIX } from "@platform/lib/queue";
import { isNewTabModClick } from "@platform/lib/new-tab-gesture";
import { appPathFromPath, viewFsPathFromPath } from "@shell/current-apps-lib";
import { nodeName, type RailPlace } from "@shell/claude-rail/claude-rail-lib";
import { modeTitle } from "@platform/lib/mode-name";
import { canvasNameFromPath, isEnvSlug, type WorkbenchEnv } from "@apps/canvases/api";
import type { AnnPage } from "@apps/claude/ann/types";
import { isAbsoluteDir, isTasksUrl, tasksPageUrl, tasksSeedKey } from "@shell/tasks-tab-lib";
import { BOTS_PREFIX, BOTS_TITLE_MARK, botHref, isBotId } from "@apps/bots/routes";
import { isAppPath, VIEW_PARAM, viewSurvivesSwitch } from "@apps/explorer/lib/frame-mode-url";
import { blankLike, browserPageUrl, chatOf, hostOf, profileOf, sameBrowserPage, startPageUrl, tabProfile, webUrlOf } from "./browser/browser-lib";
import { HISTORY_PAGE, historyProfileOf } from "./browser/history-lib";
import { browserFeatureOn } from "@platform/lib/browser-flag";
import { defaultProfileId } from "@platform/lib/browser-profiles";

export const HOME_URL = "/home";
/** A NEW TAB's page (SPEC §56 WS-44): a search, until something is picked in
 *  it. The strip's + and ⌘T open a menu now (NewTabMenu); the page answers
 *  only its own address. */
export const NEW_TAB_URL = "/new-tab";
/** A BROWSER TAB's page (SPEC §58): `/browser?url=<web url>`, its slot
 *  covered by a native web view. Blank, `/browser` alone. */
export const BROWSER_URL = "/browser";
export const TABS_PARAM = "_tabs";
export const RIGHT_PARAM = "_right";
/** HOW MANY OF THE STRIP'S FIRST TABS ARE PINNED (Chrome's pinned tabs; owner,
 *  2026-12-02). Pinned tabs are always the strip's first ones, so a count is
 *  the whole of it — HOME INCLUDED: it is tab 0, always pinned (owner,
 *  2026-12-03). Absent: Home alone is pinned, so it is written only when
 *  another tab is pinned too. A URL from before that rule (Home unpinned,
 *  moved or closed) reads back with Home at 0, the tabs it had pinned still
 *  pinned (`parseHostUrl`). */
export const PINNED_PARAM = "_pinned";

// The active tab's slot in `_tabs`: a literal `.` (its url IS the host's own
// location). Every real item is `encodeURIComponent(path+query)` and so starts
// `%2F`, so neither marker can collide with one.
const ACTIVE_SLOT = ".";
// …or, when the active tab is not a page of this SPA (a `/render?…` runtime
// page, which the server answers with the page itself — a host reloaded there
// would come back as a bare app), the host sits on Home and names it here.
const EXPLICIT_ACTIVE = "!";

interface UrlParts {
  path: string;
  // Without its leading `?`; "" when there is none.
  query: string;
  // With its leading `#`; "" when there is none.
  hash: string;
}

function splitUrl(url: string): UrlParts {
  const h = url.indexOf("#");
  const hash = h === -1 ? "" : url.slice(h);
  const rest = h === -1 ? url : url.slice(0, h);
  const q = rest.indexOf("?");
  return {
    path: q === -1 ? rest : rest.slice(0, q),
    query: q === -1 ? "" : rest.slice(q + 1),
    hash,
  };
}

function joinUrl({ path, query, hash }: UrlParts): string {
  return path + (query ? "?" + query : "") + hash;
}

function querySegments(query: string): string[] {
  return query ? query.split("&").filter((s) => s.length > 0) : [];
}

function paramOf(query: string, name: string): string | null {
  const seg = querySegments(query).find((s) => s.startsWith(name + "="));
  return seg === undefined ? null : seg.slice(name.length + 1);
}

function withoutParams(query: string, names: string[]): string {
  return querySegments(query)
    .filter((s) => !names.some((n) => s === n || s.startsWith(n + "=")))
    .join("&");
}

/** A url without its hash: what a tab records (a frame's live location is
 *  read as pathname+search) and what the host URL lists. */
export function stripHash(url: string): string {
  const h = url.indexOf("#");
  return h === -1 ? url : url.slice(0, h);
}

// THE SHELL'S OWN ROUTES — documents whose router can be asked to navigate in
// place (router.ts NAVIGATE_URL_EVENT) and locations the host may sit on. A
// closed list (App.tsx's dispatch; keep in step when a route is added) because
// the alternative, "anything not /render", would call every page the server
// answers on its own an SPA page. NOT `/onboarding`: the setup wizard is the
// whole window, never a tab.
const SHELL_ROUTES = new Set([
  "/",
  "/home",
  "/apps",
  "/tasks",
  "/preferences",
  "/templates",
  "/monitor",
  "/marketplace",
  "/canvases",
  "/bots",
  "/ai-models",
  "/explorer",
  "/claude-config",
  "/claude-md",
  "/skills",
  "/install",
  "/new-tab",
  "/browser",
  "/browser-history",
]);
const SHELL_ROUTE_PREFIXES = [
  "/apps/",
  "/canvases/",
  "/bots/",
  "/ai-models/",
  "/marketplace/",
  "/explorer/view",
  "/explorer/embed",
];

/** Is `url` a page of this SPA (see SHELL_ROUTES)? */
export function isSpaUrl(url: string): boolean {
  const { path } = splitUrl(url);
  return path === "" || SHELL_ROUTES.has(path) || SHELL_ROUTE_PREFIXES.some((p) => path.startsWith(p));
}

// May the HOST document sit on `url`? Only an SPA page that is not an embed
// spelling: IS_EMBED is read once at load, so a host reloaded on
// `/explorer/embed/…` or `?embed=1` would boot chrome-free and never be a host
// again. Such an active tab is named explicitly (`!`) like a non-SPA one.
function hostCanSit(url: string): boolean {
  if (!isSpaUrl(url)) return false;
  const { path, query } = splitUrl(url);
  if (path.startsWith("/explorer/embed")) return false;
  // DECODED, as the page itself reads it (router.ts IS_QUERY_EMBED goes
  // through URLSearchParams): `embed=%31` boots an embed too.
  return !querySegments(query).some((seg) => {
    try {
      return decodeURIComponent(seg.replace(/\+/g, " ")) === "embed=1";
    } catch {
      return false;
    }
  });
}

/** A path+query this origin serves, as a browser would resolve it. Starting
 *  with one `/` is not enough: the URL parser reads `\` as `/` and drops tabs
 *  and newlines before resolving, so `/\evil.example/x` and `/<tab>/evil…` name
 *  another origin. Nothing a tab's own URL holds needs those characters raw. */
export function isPlainPath(url: string): boolean {
  if (!url.startsWith("/") || url.startsWith("//")) return false;
  return !/[\\\u0000-\u001f\u007f]/.test(url);
}

/** Is `url` Home (`/` is the front door, which is Home)? */
export function isHomeUrl(url: string): boolean {
  const { path } = splitUrl(url);
  return path === HOME_URL || path === "/" || path === "";
}

/** Is `url` a whole `_tabs` list read as one item — the host's comma-joined
 *  list re-encoded by a query round trip (`,` → `%2C`) and decoded whole:
 *  `/home,/explorer/view/…,.`. Home is every strip's tab 0, so such a list
 *  starts with Home — its own query and all (`/home?x=1,/explorer/…,.`) —
 *  and every item after it is one the list writes: a path, or `.` for the
 *  page itself, either marked active (`!`). No page's own url reads so:
 *  `/home,…` is no route, and a comma in Home's own query (`/home?q=a,b`) is
 *  followed by a word, not by a path. */
export function isTabsListUrl(url: string): boolean {
  const items = url.split(",");
  if (items.length < 2 || !isHomeUrl(items[0])) return false;
  return items.slice(1).every((item) => {
    const body = item.startsWith(EXPLICIT_ACTIVE) ? item.slice(EXPLICIT_ACTIVE.length) : item;
    return body === "." || body.startsWith("/");
  });
}

// Segment by segment, as the router reads a path (`fsPathFromLocation`):
// `decodeURI` leaves `%3B`, `%2C`, `%23` … encoded, so `a%3Bb.html` and
// `a;b.html` — one file — read as two pages. A segment that does not decode
// is kept as it is.
function decodePath(path: string): string {
  return path
    .split("/")
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    })
    .join("/");
}

function isLayoutSentinel(path: string): boolean {
  return /^\/explorer\/(view|embed)\/_(panel|tab)$/.test(path);
}

/** Is `url` a browser tab's page (`/browser`, any query)? */
export function isBrowserUrl(url: string): boolean {
  return splitUrl(url).path === BROWSER_URL;
}

/** A page of the browser family (a web tab, a profile's History) while the
 *  Browser switch is off: no page at all, so no tab and no pin (D1803). */
export function isBrowserPageOff(url: string): boolean {
  if (browserFeatureOn()) return false;
  const { path } = splitUrl(url);
  return path === BROWSER_URL || path === HISTORY_PAGE;
}

/** `samePage` without the Git half: the same path (and, where the query is
 *  the page, the same query), whatever mode an explorer view is in. A PINNED
 *  tab's own page is this: it switches its modes in place, Git too, and any
 *  other page it is asked for opens in a new tab. */
export function samePath(a: string, b: string): boolean {
  const pa = splitUrl(a);
  const pb = splitUrl(b);
  const norm = (p: string) => (p === "/" || p === "" ? HOME_URL : decodePath(p));
  if (norm(pa.path) !== norm(pb.path)) return false;
  // …and a browser tab's: its web page AND its profile (D1741, BT-15; a tab
  // naming none is the default's) — never the chat it is attached to, nor
  // a view it adopted.
  if (pa.path === BROWSER_URL) return sameBrowserPage(a, b, defaultProfileId());
  // …and a profile's History page: one tab per profile (D1743).
  if (pa.path === HISTORY_PAGE) return historyProfileOf(a) === historyProfileOf(b);
  if (!isSpaUrl(a) || isLayoutSentinel(pa.path)) return pa.query === pb.query;
  return true;
}

/**
 * IS `url` STILL THE PINNED TAB'S OWN PAGE (`pinned`, where it stands)? Its
 * query and its modes (Git too, `samePath`), the Bots page's every bot
 * (`sameTab`), and a non-SPA app page's own params (the same app, `path=`):
 * all stay in the pinned tab. Anything else is another page — it opens in a
 * new tab, and the pinned one stays (WS-7).
 */
export function samePinnedPage(pinned: string, url: string): boolean {
  if (samePath(pinned, url) || sameTab(pinned, url)) return true;
  // A pinned BROWSER tab browses freely (SPEC §58): every web page it goes to
  // is its own page, never one it is sent back from.
  if (isBrowserUrl(pinned) && isBrowserUrl(url)) return true;
  // A pin restored on the RETIRED split view (`_panel`, removed 2026-12): its
  // frame redirects itself to the split's first pane (App.tsx), and that is
  // still the pin's page — put back, it would redirect again, forever. The
  // tab's url then takes the landing, so the pin migrates. Only THAT landing
  // (its readable first pane): matching every page would read each later pin
  // as this one's duplicate. An unreadable layout's landing (the start folder)
  // is the pinned-tab net's alone (`panelPinLanding`).
  if (PANEL_SENTINEL.test(splitUrl(pinned).path)) return panelPinLanding(pinned, url, true);
  if (isSpaUrl(pinned) || isSpaUrl(url)) return false;
  const a = splitUrl(pinned);
  const b = splitUrl(url);
  return a.path === b.path && new URLSearchParams(a.query).get("path") === new URLSearchParams(b.query).get("path");
}

/** ARE TWO PINS ONE PIN (D1796)? The same page (`samePinnedPage`) — but two
 *  browser tabs only on the same web page in the same profile (`samePath`):
 *  each web page is a pin of its own, wherever its tab browses meanwhile. */
export function samePin(a: string, b: string): boolean {
  return isBrowserUrl(a) && isBrowserUrl(b) ? samePath(a, b) : samePinnedPage(a, b);
}

const PANEL_SENTINEL = /^\/explorer\/(view|embed)\/_panel$/;

/** Is `url` where a retired `_panel` pin's frame redirects itself (App.tsx)?
 *  Its first pane, or the start folder when the layout is unreadable — which
 *  this lib cannot know, so then any explorer view counts, unless `strict`
 *  (page identity: dedup, "pinned already?") where an unreadable one matches
 *  nothing. The pinned-tab net (WorkspaceHost `readTab`) asks it loose, so
 *  the redirect is not undone forever. */
export function panelPinLanding(panel: string, url: string, strict = false): boolean {
  if (!PANEL_SENTINEL.test(splitUrl(panel).path)) return false;
  // An empty rest is the root (`/explorer/view/`, where a `/` pane lands).
  const m = /^\/explorer\/(?:view|embed)\/(.*)$/.exec(splitUrl(url).path);
  if (!m || PANEL_SENTINEL.test(splitUrl(url).path)) return false;
  const query = splitUrl(panel).query;
  const pane = firstPanelPane(query ? "?" + query : "");
  if (!pane) return !strict;
  // The landing's segments are url-encoded; the pane's path is already a
  // filesystem path (decoded again, a literal `%` in it would never match).
  const norm = (p: string) => rootedFsPath(p.replace(/^\/+/, "")).replace(/(.)\/+$/, "$1");
  return norm(decodePath(m[1])) === norm(pane.path);
}

/** Is `url` an explorer view in its Git mode (`_mode=git`, read decoded)? */
function isGitView(url: string): boolean {
  const { path } = splitUrl(url);
  if (path !== EXPLORER_VIEW && !path.startsWith(EXPLORER_VIEW + "/")) return false;
  return modeOf(url) === "git";
}

/**
 * Two urls name the same PAGE — what the open rules ask before opening a tab.
 * The decoded pathname, query and hash ignored (a tab that has since changed
 * its sort is still that page), `/` the same as `/home`. Where the QUERY is the
 * page it counts too: a non-SPA page (`/render` is one path for every app) and
 * the explorer's `_panel`/`_tab` sentinels, whose whole layout is the query.
 * An explorer view's GIT mode is a page of its own (WS-25): `<p>` and
 * `<p>?_mode=git` are two pages, so neither is ever matched to the other;
 * every other `_mode` is the same page as the view's default.
 */
export function samePage(a: string, b: string): boolean {
  return samePath(a, b) && isGitView(a) === isGitView(b);
}

/** A requested url, reduced to what a tab can hold: a same-origin
 *  path+query+hash, or a foreign href to open outside the app. */
export type NormalizedUrl = { kind: "same"; url: string } | { kind: "foreign"; href: string };

export function normalizeOpenUrl(raw: string, base: string): NormalizedUrl | null {
  try {
    const u = new URL(raw, base);
    const origin = new URL(base).origin;
    if (u.origin !== origin) {
      // Only web links leave the app; `javascript:` and friends go nowhere.
      return u.protocol === "http:" || u.protocol === "https:" ? { kind: "foreign", href: u.href } : null;
    }
    return { kind: "same", url: u.pathname + u.search + u.hash };
  } catch {
    return null;
  }
}

/**
 * AN IN-APP PAGE A NEW TAB MAY HOLD (SPEC §56 WS-51): `raw` resolved against
 * `base`, as the same-origin path+query+hash, when it is a page of this SPA
 * (`isSpaUrl`, the embed spellings included — a tab holds those, WS-8) or a
 * `/render` page; null for anything else — another origin, `/api/…` (raw
 * bytes, downloads), the setup wizard, a static file, `javascript:`, `blob:`.
 */
export function tabPageUrl(raw: string, base: string): string | null {
  const n = normalizeOpenUrl(raw, base);
  if (!n || n.kind !== "same" || !n.url.startsWith("/")) return null;
  const { path } = splitUrl(n.url);
  return isSpaUrl(n.url) || path === "/render" ? n.url : null;
}

/** A click on a link, as `newTabClickUrl` reads it (plain data, so the rule
 *  is testable without a DOM). */
export interface NewTabClick {
  /** "click" (primary, or a key's Enter) or "auxclick" (the middle button). */
  type: string;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
  /** The platform's new-tab modifier is ⌘ (macOS), else Ctrl. */
  isMac: boolean;
  /** The anchor's `href` attribute as written (null: none). */
  href: string | null;
  /** The anchor's resolved `href` property. */
  resolved: string;
  /** The anchor's `target` attribute ("" when none). */
  target: string;
  /** The anchor carries `download`. */
  download: boolean;
}

/**
 * A LINK CLICK THAT MEANS "A NEW TAB" IN A WORKSPACE (SPEC §56 WS-51): the
 * in-app page (`tabPageUrl`) it should open as a tab of the host, else null
 * (the click is left alone). New-tab gestures: ⌘-click (Ctrl off macOS, with
 * or without Shift), the middle button, and a plain click on a `_blank`
 * link. Never: a click a component already took (`defaultPrevented`), Alt
 * (a download in a browser), a `download` link, an in-page `#` link, or any
 * link that is not an in-app page. `here` is the document's own path+query.
 */
export function newTabClickUrl(c: NewTabClick, base: string, here: string): string | null {
  if (c.defaultPrevented || c.download || c.altKey || c.href === null) return null;
  const attr = c.href.trim();
  if (!attr || attr.startsWith("#") || /^javascript:/i.test(attr)) return null;
  const plain = c.button === 0 && !c.metaKey && !c.ctrlKey && !c.shiftKey;
  const gesture =
    c.type === "auxclick"
      ? c.button === 1
      : c.type === "click" && (isNewTabModClick(c, c.isMac) || (plain && c.target.trim().toLowerCase() === "_blank"));
  if (!gesture) return null;
  const url = tabPageUrl(c.resolved, base);
  if (url === null) return null;
  // A link to a place on this very page is a scroll, not a page.
  const { path, query, hash } = splitUrl(url);
  if (hash && joinUrl({ path, query, hash: "" }) === stripHash(here)) return null;
  return url;
}

/**
 * A WEB LINK PRESSED IN THE RIGHT PANEL'S CHAT (D1742): the web address it
 * opens as a browser tab by the host's open rule — in the PROFILE of the web
 * chat the panel shows (`webLinkProfile`) — else null (left alone). The chat's
 * links are plain `target=_blank` anchors that would otherwise leave through
 * the native window's link policy, which knows no profile. A plain click or a
 * new-tab gesture (⌘/Ctrl, the middle button); never one a component took,
 * Alt, a `download`, or anything but http(s).
 */
export function panelWebLinkUrl(c: Omit<NewTabClick, "target" | "isMac" | "shiftKey">): string | null {
  if (c.defaultPrevented || c.download || c.altKey || c.href === null) return null;
  const gesture = c.type === "auxclick" ? c.button === 1 : c.type === "click" && c.button === 0;
  if (!gesture || !/^https?:\/\//i.test(c.resolved)) return null;
  return c.resolved;
}

/** WHICH PROFILE A WEB LINK OPENS IN (D1742): a link from the host's own
 *  document (the right panel) takes the profile of the web chat the panel
 *  shows; from a tab's page, or with no web chat there, none — the browser
 *  host then takes the last used. */
export function webLinkProfile(fromOwnDocument: boolean, panelChatProfile: string | null): string | null {
  return fromOwnDocument ? panelChatProfile : null;
}

/** A url's `_mode`, "" when it names none. */
function modeOf(url: string): string {
  return new URLSearchParams(splitUrl(url).query).get("_mode") ?? "";
}

/** Is `url` a new tab's page (WS-44)? */
export function isNewTabUrl(url: string): boolean {
  return splitUrl(url).path === NEW_TAB_URL;
}

/** Is `url` the Bots page or one of its pages (`/bots`, `/bots/<id>`,
 *  `/bots/apps`…)? */
export function isBotsUrl(url: string): boolean {
  const { path } = splitUrl(url);
  return path === BOTS_PREFIX || path.startsWith(BOTS_PREFIX + "/");
}

/** THE PAGES THAT ARE A TAB OF THEIR OWN (owner, 2026-12-01): the Tasks page
 *  (WS-49) and the Bots page (WS-50). One tab each: an open of either shows
 *  that tab or appends it, never taking over the tab on screen, and a hop to
 *  either from another tab is the host's. Null for every other page. */
export type OwnTabKind = "tasks" | "bots";
export function ownTabKind(url: string): OwnTabKind | null {
  if (isTasksUrl(url)) return "tasks";
  if (isBotsUrl(url)) return "bots";
  return null;
}

/** Do `a` and `b` belong in ONE tab? The same page (`samePage`) — and every
 *  page of the Bots page is its one tab, whatever bot or sub-page it shows
 *  (WS-50): `/bots/x` and `/bots/apps` are the Bots tab's two addresses, not
 *  two tabs. */
export function sameTab(a: string, b: string): boolean {
  if (samePage(a, b) || (isBotsUrl(a) && isBotsUrl(b))) return true;
  const k = singletonPage(a);
  return k !== null && k === singletonPage(b);
}

/** The settings pages and the shell sections that are ONE TAB each whatever
 *  their query or sub-path (owner, 2026-12-04: "why do I duplicate
 *  preferences tab" — a page that writes its own section into its address,
 *  Preferences' `?s=`, stopped matching the menu's bare entry): the key the
 *  tab is matched on, else null. */
const SINGLETON_PATHS = ["/preferences", "/claude-config", "/skills", "/templates"];
function singletonPage(url: string): string | null {
  const path = decodePath(splitUrl(url).path).replace(/\/+$/, "");
  if (SINGLETON_PATHS.includes(path)) return path;
  return sectionOf(path);
}

/** Which of the Bots page's pages `url` names: its decoded path without a
 *  trailing slash (`/bots/b1/` is `/bots/b1`, `/bots/` the bare door). */
function botsPage(url: string): string {
  return decodePath(splitUrl(url).path).replace(/\/+$/, "") || BOTS_PREFIX;
}

/** What an open does (SPEC §56 WS-5, D1585). An open never takes over the
 *  tab on screen: it shows a tab that already holds the page, or adds one. */
export type OpenPlan = { kind: "activate"; index: number; navigate: boolean } | { kind: "append" };

/** Is `url` a canvas editor page (`/canvases/<env>/<name>`)? */
function isCanvasPage(url: string): boolean {
  return canvasNameFromPath(splitUrl(url).path) !== null;
}

/**
 * THE PAGES ONE TAB HOLDS WHATEVER ITS ADDRESS SAYS (D1585): Home (tab 0,
 * pinned, WS-7), the Tasks page and the Bots page (a tab of their own each,
 * WS-49, WS-50) and a canvas (one canvas, one frame: two frames on one canvas
 * would both write its clone, WS-46). An open of one of these finds its tab by
 * PAGE (`sameTab`); every other page by its exact address (`sameUrl`).
 */
function oneTabPerPage(url: string): boolean {
  return isHomeUrl(url) || ownTabKind(url) !== null || isCanvasPage(url) || singletonPage(url) !== null;
}

/**
 * TWO TAB ADDRESSES ARE THE SAME (D1585, the owner's "exact URL match"): the
 * path decoded segment by segment as the router reads it, `/` the same as
 * `/home`, and the query byte for byte — the hash aside (a tab's url never
 * holds one, `stripHash`). `/x` and `/x?sort=name` are two addresses.
 */
export function sameUrl(a: string, b: string): boolean {
  const pa = splitUrl(a);
  const pb = splitUrl(b);
  const norm = (p: string) => (p === "/" || p === "" ? HOME_URL : decodePath(p));
  return norm(pa.path) === norm(pb.path) && pa.query === pb.query;
}

/** Does showing the tab on `url`'s page (at `at`) also navigate it? When the
 *  request carries its own query or hash and differs from where the tab is
 *  (a deep link's params must apply); a bare url only switches — but for the
 *  Tasks page, whose seed is its address, a request naming another seed or
 *  none navigates it (WS-27), and for the Bots page another of its pages
 *  (another bot, its Apps) does, while a bare `/bots` only switches (WS-50). */
export function showNavigates(at: string, url: string): boolean {
  const { query, hash } = splitUrl(url);
  const reseed = isTasksUrl(url) && tasksSeedKey(url) !== tasksSeedKey(at);
  const rebot = isBotsUrl(url) && botsPage(url) !== BOTS_PREFIX && botsPage(url) !== botsPage(at);
  // AI Models / the Community are one tab across their sub-pages: an open
  // naming another sub-page (`/ai-models/playground`, `/marketplace/app/x`)
  // moves the tab there, as a query would.
  const subPath = (u: string) => decodePath(splitUrl(u).path).replace(/\/+$/, "");
  const resection = sectionOf(subPath(url)) !== null && subPath(url) !== subPath(at);
  return ((query !== "" || hash !== "") && url !== at) || reseed || rebot || resection;
}

/**
 * The open rules (SPEC §56 WS-5, D1585: "every open … should be new tab,
 * unless it is already open in which case we show that as active tab"), for
 * a strip of tab `urls` (Home at 0). Every open the host makes is a CROSS-PAGE
 * one (a sidebar row, a favourite, a Settings-menu entry, a notification, a
 * search pick, a tab's hop to another page — `hopStaysInTab` keeps a page's
 * own hops out of here):
 *   - Home, the Tasks page, the Bots page, a canvas, the settings pages
 *     (Preferences, Claude Code, Skills, Templates) and the AI Models and
 *     Community sections (`oneTabPerPage`): the
 *     tab already on that page is shown, and navigated when `showNavigates`;
 *     none → a new tab at the end;
 *   - any other page: the tab on EXACTLY that address (`sameUrl`) is shown —
 *     navigated only to apply a hash the request carries; none → a new tab at
 *     the end, even when another tab shows the same path with other params —
 *     except a BARE open of an `.html` explorer view (an app's entry page,
 *     D1595), which shows a tab rendering that page whatever its query.
 * The tab on screen is never taken over, so nothing there is left and its
 * leave guard is never asked.
 * A WEB PAGE (`/browser`, SPEC §58) is always a new tab at the end: it never
 * reuses another browser tab (the host shows a tab already on that exact web
 * url before it asks, browser-host), and the + menu's "Browser" is a new
 * blank one each time.
 */
export function planOpen(urls: readonly string[], url: string, active = -1): OpenPlan {
  if (isBrowserUrl(url)) return planWebChatOpen(urls, url, active);
  if (oneTabPerPage(url)) {
    const hit = urls.findIndex((u) => sameTab(u, url));
    return hit === -1 ? { kind: "append" } : { kind: "activate", index: hit, navigate: showNavigates(urls[hit], url) };
  }
  let hit = urls.findIndex((u) => sameUrl(u, url));
  // A BARE open of a page shown rendered (a quick link to an app: its entry
  // page, D1595) shows the tab already on that page even when the page has
  // written its own state into the address since (`?d=…`, a chat pane's
  // `_side`) — else every Recent click on such an app made another tab
  // (owner, 2026-12-07, PR #2723). An open that carries a query or a hash
  // keeps the exact-address rule (a hash navigates the tab it lands on, which
  // would drop that tab's own query). Of several tabs on the page: the one on
  // screen (`active`), else the newest — the one the reader opened last.
  if (hit === -1 && isBareRenderedHtml(url)) {
    if (active >= 0 && active < urls.length && sameRenderedPage(urls[active], url)) hit = active;
    else for (let i = urls.length - 1; i >= 0 && hit === -1; i--) if (sameRenderedPage(urls[i], url)) hit = i;
  }
  return hit === -1 ? { kind: "append" } : { kind: "activate", index: hit, navigate: splitUrl(url).hash !== "" };
}

/** A `/browser` open (D1741, D1742). One naming a CHAT (a web chat's door,
 *  claude-rail `webChatHref`): the tab attached to that chat is shown; else
 *  the active tab when it is a BLANK browser tab of the same profile (an
 *  untouched start page counts, D1740), not attached to any chat, is moved
 *  there; else a new tab. Never another tab taken over. Any other `/browser`
 *  open — the + menu's Browser, whose start pages all read alike — a new tab,
 *  as before. */
function planWebChatOpen(urls: readonly string[], url: string, active: number): OpenPlan {
  const chat = chatOf(url);
  if (!chat) return { kind: "append" };
  const hit = urls.findIndex((u) => isBrowserUrl(u) && chatOf(u) === chat);
  if (hit !== -1) return { kind: "activate", index: hit, navigate: false };
  const cur = active >= 0 && active < urls.length ? urls[active] : null;
  const def = defaultProfileId();
  if (cur && isBrowserUrl(cur) && blankLike(cur) && !chatOf(cur) && tabProfile(cur, def) === tabProfile(url, def)) {
    return { kind: "activate", index: active, navigate: true };
  }
  return { kind: "append" };
}

/** An explorer view of an `.html` page with no query and no hash: a quick
 *  link's address for an app's entry page (`appOpenUrl`, launcher
 *  `_folder_row`). */
function isBareRenderedHtml(url: string): boolean {
  const { path, query, hash } = splitUrl(url);
  return query === "" && hash === "" && explorerOf(path) === EXPLORER_VIEW && /\.html$/i.test(path);
}

/** Is tab `tab` on `url`'s page, shown rendered (no `_mode`, or `_render`) —
 *  whatever else its query holds? */
function sameRenderedPage(tab: string, url: string): boolean {
  const mode = modeOf(tab);
  return (
    (mode === "" || mode === RENDER_MODE) &&
    explorerOf(splitUrl(tab).path) === EXPLORER_VIEW &&
    decodePath(splitUrl(tab).path) === decodePath(splitUrl(url).path)
  );
}

/**
 * DOES AN OPEN MOVE TAB `self` (SPEC §56 WS-49)? True when the open rules
 * (`planOpen`) navigate that tab — the page is its own and the request
 * navigates it (Open in Tasks' `?peek=` at the Tasks tab) — and when `self` is
 * no tab of the strip (-1). False when the open only shows or appends ANOTHER
 * tab: the tab stays on its page. The host's Tasks form closes for a page hop
 * only when this is true of the tab that asked for it.
 */
export function openMovesTab(urls: readonly string[], url: string, self: number): boolean {
  if (self < 0 || self >= urls.length) return true;
  const plan = planOpen(urls, url);
  return plan.kind === "activate" && plan.index === self && plan.navigate;
}

/** The section of the shell whose sub-paths are one page's own tabs — AI
 *  Models (`/ai-models/<tab>`) and the Community (`/marketplace`, its
 *  `/installed` and `/app/<slug>`) — else null. */
function sectionOf(path: string): string | null {
  for (const s of ["/ai-models", "/marketplace"]) if (path === s || path.startsWith(s + "/")) return s;
  return null;
}

/** The explorer's spelling `path` is under (`/explorer/view` or
 *  `/explorer/embed`), else null. */
function explorerOf(path: string): string | null {
  for (const s of [EXPLORER_VIEW, "/explorer/embed"]) if (path === s || path.startsWith(s + "/")) return s;
  return null;
}

/** What a page's hop says about itself (router.ts `NavCall`'s opts): the
 *  hop replaces the page's own history entry (`replace`), and the page asks
 *  to keep it in its tab (`stay`). */
export interface HopHint {
  replace?: boolean;
  stay?: boolean;
}

/**
 * DOES A HOP A TAB'S OWN PAGE MAKES STAY IN THAT TAB (D1585; Chrome's in-site
 * navigation)? `from` is where the tab stands, `to` where the hop goes.
 * In-page — the tab goes there itself:
 *   - its own page (`samePinnedPage`): a query, a hash, a mode (Listing ⇄
 *     Git too), a `view`, a Preferences section, a Claude Code tab, the Bots
 *     page's other bots and pages, a `/render` app's own params;
 *   - a section's own tabs: AI Models' tabs, the Community's pages;
 *   - in the explorer, a FOLDER or a FILE: a row, a subfolder, a crumb, the
 *     parent, a search's landing, a path typed into the path box — from a
 *     folder, a file or the explorer's home page (`/explorer`) alike;
 *   - a hop that replaces its own history entry (`replace`: a page moving
 *     itself — a deleted canvas to its catalog, a renamed one, a redirect);
 *   - any hop from the old `/new-tab` page, which IS the new tab (WS-44);
 *   - a hop the page asks to keep (`stay`): the canvas catalog's card open,
 *     whose transition grows the card into the canvas in this tab. The open
 *     rules' one-tab-per-canvas still holds: a canvas another tab shows is
 *     that tab (the caller's `tabAlreadyOn`).
 * Everything else is CROSS-PAGE (an app, a canvas, another settings page, a
 * link to another page) and opens by the open
 * rules — a new tab, or the tab already on that address.
 * A PINNED tab (`pinned`; Home always) keeps only its own page (WS-7): even a
 * folder or a section's other tab is a new tab from it.
 */
export function hopStaysInTab(from: string, to: string, hint?: HopHint, pinned = false): boolean {
  if (samePinnedPage(from, to)) return true;
  if (pinned) return false;
  if (hint?.replace === true || hint?.stay === true || isNewTabUrl(from)) return true;
  const a = decodePath(splitUrl(from).path);
  const b = decodePath(splitUrl(to).path);
  const section = sectionOf(a);
  if (section !== null && section === sectionOf(b)) return true;
  // In the explorer every hop stays: a folder and a FILE alike (owner,
  // 2026-12-05: "if we open file from file explorer it should open in same
  // tab"), from its home page (`/explorer`) too.
  const explorer = explorerOf(b);
  return explorer !== null && (explorer === explorerOf(a) || a.replace(/\/$/, "") === "/explorer");
}

/**
 * A TAB MOVING BY ITSELF (SPEC §56 WS-46): the strip index of ANOTHER tab that
 * already shows the page `url` names, else -1. Asked for a hop tab `self` is
 * about to make and for a location it was found on; `urls[self]` is where it
 * stood before. A change on its own page (a param, a hash, a mode that is not
 * Git) is never a move, so a tab is never taken off the page it is on. A
 * change ACROSS its Git view is (WS-25: `<p>` and `<p>?_mode=git` are two
 * pages) — the mode menu asks first (`planModeSwitch`); this is the net under
 * Back / Forward inside the tab.
 */
export function tabAlreadyOn(urls: readonly string[], self: number, url: string): number {
  // Two browser tabs may show one site (SPEC §58): a browser tab going where
  // another one is never yields to it.
  if (isBrowserUrl(url)) return -1;
  const own = urls[self];
  // The Bots tab going to another of its own pages is not moving either; any
  // other tab on a Bots page is the ONE Bots tab's place (`sameTab`, WS-50).
  if (own === undefined || sameTab(own, url)) return -1;
  return urls.findIndex((u, i) => i !== self && sameTab(u, url));
}

/** `url` with its `_mode` made `mode`'s ("" drops it) — `shown`, the mode
 *  that puts it on — and its `view` dropped when it was the mode left's
 *  state (`viewSurvivesSwitch`, lib/frame-mode-url's rule: an app's own
 *  `view` stays across app ⇄ Code ⇄ Git). Every other segment is kept byte
 *  for byte. */
function withModeOf(url: string, mode: string, shown: string, defaultMode: string): string {
  const parts = splitUrl(url);
  const keepView = viewSurvivesSwitch(modeOf(url) || defaultMode, shown, isAppPath(parts.path));
  const segs = querySegments(parts.query).filter((s) => {
    const { name } = readSegment(s);
    return name !== "_mode" && (keepView || name !== VIEW_PARAM);
  });
  if (mode) segs.push("_mode=" + encodeURIComponent(mode));
  return joinUrl({ ...parts, query: segs.join("&") });
}

/**
 * A TAB SWITCHING ITS OWN MODE ONTO A PAGE ANOTHER TAB SHOWS (SPEC §56 WS-46;
 * D1551): asked BEFORE the switch, so the asking tab never flashes the other
 * mode. `url` is where the switch would put tab `self` (its URL after the
 * switch); `defaultMode` the mode an absent `_mode` means there. Null: the
 * switch happens in place — no other tab is on that page (only a switch
 * across the Git view can find one, `samePage`). Else the tab to show
 * (`index`) and, when it shows another non-Git mode than the one picked, that
 * mode (`mode`, else null: the reader asked for it) — its page switches by its
 * own path — and the URL it would then stand on (`navigate`), for a tab whose
 * page has not loaded (nothing there to flush).
 */
export function planModeSwitch(
  urls: readonly string[],
  self: number,
  url: string,
  defaultMode: string,
): { index: number; mode: string | null; navigate: string | null } | null {
  const own = urls[self];
  if (own === undefined || !samePath(own, url) || samePage(own, url)) return null;
  const index = urls.findIndex((u, i) => i !== self && samePage(u, url));
  if (index === -1) return null;
  const want = modeOf(url);
  const same = (want || defaultMode) === (modeOf(urls[index]) || defaultMode);
  if (same) return { index, mode: null, navigate: null };
  return { index, mode: want || defaultMode, navigate: withModeOf(urls[index], want, want || defaultMode, defaultMode) };
}

/**
 * A HOP ONTO ANOTHER TAB'S PAGE THAT ONLY ASKS FOR ANOTHER MODE (WS-46; a
 * link or a crumb naming `<p>?_mode=code` while a tab shows `<p>` in
 * Markdown): the mode it asks for ("" — the page's default), so the host
 * switches that tab by its page's own switch (its edits flushed first)
 * rather than by a navigation. Null when the two differ in anything else
 * (`view` aside: it follows the mode — except on an app's page, where a hop
 * naming a `view` asks for that view, so one the switch would not keep is an
 * ordinary open, D1579) or ask for the same mode — an ordinary open then,
 * which carries the hop's url.
 */
export function modeOnlyHop(other: string, url: string): string | null {
  if (!samePage(other, url)) return null;
  const a = splitUrl(stripHash(other));
  const b = splitUrl(stripHash(url));
  if (decodePath(a.path) !== decodePath(b.path)) return null;
  const rest = (q: string) =>
    querySegments(q)
      .filter((s) => {
        const { name } = readSegment(s);
        return name !== "_mode" && name !== VIEW_PARAM;
      })
      .sort()
      .join("&");
  if (rest(a.query) !== rest(b.query)) return null;
  const view = (q: string) => new URLSearchParams(q).get(VIEW_PARAM);
  const want = modeOf(url);
  // On an app's page a hop naming a `view` asks for that exact view: a
  // mode-only switch would keep the other tab's own, or drop it when the
  // switch crosses Reader / Annotate (`viewSurvivesSwitch`; "" is the page's
  // default, which on an app's page reads none).
  if (isAppPath(b.path) && view(b.query) !== null) {
    if (view(b.query) !== view(a.query) || !viewSurvivesSwitch(modeOf(other), want, true)) return null;
  }
  return want === modeOf(other) ? null : want;
}

/**
 * Where a tab that LANDED on a page another tab shows is put back (WS-46):
 * the page it stood on (`urls[self]`), or nowhere — it closes — when that is
 * no page of its own either (empty, or one another tab shows).
 */
export function landingReturn(urls: readonly string[], self: number): string | null {
  const prev = urls[self];
  if (!prev || urls.some((u, i) => i !== self && sameTab(u, prev))) return null;
  return prev;
}

/**
 * `work`, or `ms` — whichever ends first, and never a rejection: how long a
 * closed tab's frame is kept for what its page still owes (WS-46).
 */
export function settledWithin(work: PromiseLike<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    Promise.resolve(work).then(done, done);
  });
}

/** Is `url` a page one of the closed tabs' kept frames (`kept`, their urls)
 *  still shows (WS-46)? A tab opened on it mounts once that frame is gone. */
export function pageIsKept(url: string, kept: readonly string[]): boolean {
  return kept.some((k) => sameTab(k, url));
}

/**
 * The tab to activate after closing index `closed` of `count`, as an index
 * into the strip AFTER the close: the right neighbour (it slides into the
 * slot), else the left. Home (0) never closes, so the answer is ≥ 0 — and
 * closing the last tab after Home lands on Home.
 */
export function neighborAfterClose(closed: number, count: number): number {
  const left = count - 1;
  if (left <= 0) return 0;
  return Math.min(closed, left - 1);
}

/**
 * The `_tabs` value for `urls` with `active` shown: every other item
 * `encodeURIComponent`-ed, comma-joined, the active slot `.` (or `!<encoded>`
 * for a non-SPA page). `null` for Home alone: one tab is just a window.
 */
export function encodeTabsParam(urls: readonly string[], active: number): string | null {
  const activeIsSpa = hostCanSit(urls[active] ?? HOME_URL);
  if (urls.length <= 1 && activeIsSpa) return null;
  return urls
    .map((u, i) =>
      i !== active ? encodeURIComponent(u) : activeIsSpa ? ACTIVE_SLOT : EXPLICIT_ACTIVE + encodeURIComponent(u),
    )
    .join(",");
}

/**
 * The whole host URL: the active tab's own url (Home, for a non-SPA one) with
 * `_tabs` and then `_right` appended last. `right` is opaque here — stage 1
 * only carries it through.
 */
export function buildHostUrl(urls: readonly string[], active: number, right: string | null = null, pinned?: number): string {
  const activeUrl = stripHash(urls[active] ?? urls[0] ?? HOME_URL);
  const tabs = encodeTabsParam(urls, active);
  const parts = splitUrl(hostCanSit(activeUrl) ? activeUrl : HOME_URL);
  const segs = querySegments(withoutParams(parts.query, [TABS_PARAM, RIGHT_PARAM, PINNED_PARAM]));
  if (tabs !== null) segs.push(TABS_PARAM + "=" + tabs);
  // Written only when the strip is not the default one (`PINNED_PARAM`).
  if (pinned !== undefined && !isDefaultPinning(urls, pinned)) segs.push(PINNED_PARAM + "=" + pinned);
  if (right !== null) segs.push(RIGHT_PARAM + "=" + right);
  return joinUrl({ path: parts.path || HOME_URL, query: segs.join("&"), hash: "" });
}

export interface ParsedHost {
  tabs: string[];
  active: number;
  right: string | null;
  /** How many of `tabs`' first ones are pinned (`PINNED_PARAM`), Home
   *  included: always ≥ 1. */
  pinned: number;
  /** The URL listed its tabs in another order, or more or fewer of them
   *  (Home moved to the front, prepended, or a second Home dropped): the
   *  entry's per-tab arrays (ids, titles, places, `wsActive`) do not line up
   *  with `tabs` and must not be read by index. */
  reordered?: true;
}

/** Only Home is pinned: the strip `PINNED_PARAM` is left out for. */
export function isDefaultPinning(urls: readonly string[], pinned: number): boolean {
  return pinned === 1 && urls.length > 0 && isHomeUrl(urls[0]);
}

/**
 * Parse a host `pathname+search` back into the strip. HOME IS TAB 0, PINNED,
 * ALWAYS (owner, 2026-12-03: the Fused icon on the left sidebar is Home, "like
 * one pinned tab"; owner, 2026-12-04: Home is drawn again, the strip's first
 * tab, fixed — superseding "Home left the strip"). A list that does not start
 * with Home gets it (moved to the front, or
 * prepended), so a window turned into a host while on a file is `[Home, file]`
 * with the file active; a second Home is dropped (the active one is kept). An
 * old URL's `_pinned` (Home unpinned, moved or closed) keeps the tabs it
 * pinned pinned, after Home. Malformed input degrades instead of throwing: an
 * undecodable or foreign item is dropped; a list with no active slot puts the
 * location itself in as the active tab; a second active slot is ignored (`.`)
 * or read as an ordinary tab (`!`).
 */
export function parseHostUrl(url: string): ParsedHost {
  const parts = splitUrl(stripHash(url));
  const rawTabs = paramOf(parts.query, TABS_PARAM);
  const right = paramOf(parts.query, RIGHT_PARAM);
  const rawPinned = paramOf(parts.query, PINNED_PARAM);
  const own = joinUrl({ ...parts, query: withoutParams(parts.query, [TABS_PARAM, RIGHT_PARAM, PINNED_PARAM]) });
  let tabs: string[] = [];
  let active = -1;
  if (rawTabs === null) {
    tabs = [own];
    active = 0;
  } else {
    for (const item of rawTabs.split(",")) {
      if (item === ACTIVE_SLOT) {
        if (active !== -1) continue;
        active = tabs.length;
        tabs.push(own);
        continue;
      }
      const explicit = item.startsWith(EXPLICIT_ACTIVE);
      const body = explicit ? item.slice(EXPLICIT_ACTIVE.length) : item;
      if (!body) continue;
      let decoded: string;
      try {
        decoded = decodeURIComponent(body);
      } catch {
        continue;
      }
      // Same-origin paths only: an item becomes an iframe src, so a
      // hand-edited `https://…` or `javascript:` must not become a tab.
      if (!isPlainPath(decoded)) continue;
      // A mangled list read as one item is no tab (`isTabsListUrl`).
      if (isTabsListUrl(decoded)) continue;
      if (explicit && active === -1) active = tabs.length;
      tabs.push(stripHash(decoded));
    }
    if (active === -1) {
      tabs.unshift(own);
      active = 0;
    }
  }
  // The pins the URL says: its first `said` tabs (absent — Home alone).
  const said = rawPinned !== null && /^\d+$/.test(rawPinned) ? Number(rawPinned) : 0;
  // A web tab left from when the Browser switch was on is dropped (D1803); an
  // active one lands on Home.
  const activeIsHome = isHomeUrl(tabs[active]) || isBrowserPageOff(tabs[active]);
  const homeAt = isHomeUrl(tabs[active]) ? active : tabs.findIndex(isHomeUrl);
  // Every other tab, in the URL's order: the pinned ones stay the first.
  const rest = tabs.flatMap((u, i) => (isHomeUrl(u) || isBrowserPageOff(u) ? [] : [i]));
  // `/` is the front door; Home's own spelling is `/home`.
  const home = homeAt === -1 ? splitUrl(HOME_URL) : splitUrl(tabs[homeAt]);
  const out: ParsedHost = {
    tabs: [joinUrl({ ...home, path: HOME_URL }), ...rest.map((i) => tabs[i])],
    active: activeIsHome ? 0 : 1 + rest.indexOf(active),
    right,
    pinned: 1 + rest.filter((i) => i < said).length,
  };
  if (homeAt !== 0 || rest.length !== tabs.length - 1) out.reordered = true;
  return out;
}

/** The host url with ONE web tab more, shown, on the start page of the default
 *  profile: what switching Browser on leaves (D1818). Null when the strip or
 *  the shared pins (`pins`) have a web tab already. */
export function hostUrlWithWebTab(hostUrl: string, pins: readonly string[] = []): string | null {
  const p = parseHostUrl(hostUrl);
  if ([...p.tabs, ...pins].some(isBrowserUrl)) return null;
  return buildHostUrl([...p.tabs, startPageUrl()], p.tabs.length, p.right, p.pinned);
}

/** …and the entry's state for it (WorkspaceHost `HistoryWsState`): each tab's
 *  id, title, place and pin kept, one seat more for the new tab, shown. Null
 *  when the state is not of `hostUrl`'s own tabs. */
export function hostStateWithWebTab(state: unknown, hostUrl: string): Record<string, unknown> | null {
  const p = parseHostUrl(hostUrl);
  if (p.reordered || !state || typeof state !== "object") return null;
  const count = p.tabs.length;
  const was = state as Record<string, unknown>;
  const next: Record<string, unknown> = { ...was, wsActive: count };
  for (const [key, seat] of [["wsIds", `tb${Date.now().toString(36)}`], ["wsTitles", ""], ["wsPlaces", null], ["wsPins", null]] as const) {
    const list = was[key];
    if (Array.isArray(list) && list.length === count) next[key] = [...list, seat];
    else delete next[key];
  }
  return next;
}

/** A desk row as `deskOpenStamp` reads it (the current-apps table's). */
export interface DeskRowRef {
  path: string;
  canvas?: { env: string; name: string } | null;
}

/** What a tab's open stamps (`deskOpenStamp`): a desk row's folder (`app`,
 *  POST /api/current-apps/open), or a page that may be an app's ENTRY page
 *  (`entry`, POST /api/current-apps/open-entry — the server decides, and puts
 *  the app on the desk when it is one, D1595). */
export type DeskStamp = { kind: "app"; path: string } | { kind: "entry"; path: string };

/**
 * THE DESK ROW A TAB'S MOVE FROM `prev` TO `next` OPENS, to stamp it (owner,
 * 2026-12-03: "recently opened" is the last OPEN — "not switching, not closing
 * tabs"): `next`'s app (`/apps/<path>`, its folder) or canvas editor
 * (`/canvases/<env>/<name>`, the `desk` row that is that canvas's clone),
 * when `prev` was not already on that same row; else null. `prev` null: a
 * tab new on `next`. The row is all that is compared: another `_tab` or
 * param of one app page, or another node of one canvas, opens nothing. An
 * app that is not on the desk is the server's to ignore; a canvas with no row
 * has no path to name. `desk` is read only for a canvas.
 *
 * AN APP OPENED ON ITS ENTRY PAGE opens it too (D1595: a quick link opens the
 * app's entry page in the explorer, and an app opened that way joins Recent
 * even when it never was on the desk): an `/explorer/view/<…>.html` page
 * shown RENDERED (no `_mode`, or `_render`) is an `entry` stamp, by the same
 * rule — another param of that rendered page opens nothing. Its source, its
 * chat or any other mode is no row at all: reading an app's code is not
 * opening it (and coming back from the code to the page is). Only `.html` —
 * an entry page is one — so a plain file view never asks; whether the page
 * IS its folder's entry is the server's to say, since an app off the desk
 * has no row here to read.
 */
export function deskOpenStamp(prev: string | null, next: string, desk: () => readonly DeskRowRef[]): DeskStamp | null {
  const rowOf = (url: string): string | null => {
    const { path } = splitUrl(url);
    const app = appPathFromPath(path);
    if (app !== null) return "app:" + app;
    const c = canvasNameFromPath(path);
    if (c) return "canvas:" + c.env + "/" + c.name;
    const file = viewFsPathFromPath(path);
    if (file === null || !file.toLowerCase().endsWith(".html")) return null;
    const mode = modeOf(url);
    return mode === "" || mode === RENDER_MODE ? "entry:" + file : null;
  };
  const key = rowOf(next);
  if (key === null || (prev !== null && rowOf(prev) === key)) return null;
  if (key.startsWith("app:")) return { kind: "app", path: key.slice(4) };
  if (key.startsWith("entry:")) return { kind: "entry", path: key.slice(6) };
  const c = canvasNameFromPath(splitUrl(next).path);
  const row = desk().find((r) => r.canvas && c && r.canvas.env === c.env && r.canvas.name === c.name);
  return row ? { kind: "app", path: row.path } : null;
}

/** The explorer mode that shows an `.html` page as itself (no template) —
 *  the registry's first `.html` mode, so also what no `_mode` shows. */
const RENDER_MODE = "_render";

/**
 * A LOAD THAT ONLY REPLAYS A PAGE: a frame (or the window) whose navigation
 * entry's `type` (`performance.getEntriesByType("navigation")[0].type`) says
 * Back / Forward or a reload. Such a load is never an open (`deskOpenStamp`).
 * Anything else — "navigate", "prerender", or no entry to read — is not.
 */
export function navReplay(type: unknown): boolean {
  return type === "back_forward" || type === "reload";
}

/**
 * A WINDOW OPENED ON AN APP OR A CANVAS (the ⌥Space launcher's pick, a pasted
 * `/apps/<path>` or an app's entry page) opens it: the desk row to stamp at
 * boot, else null. Only a BARE deep link — no `_tabs` (a window with any tab
 * but Home always writes it, `encodeTabsParam`, so a restore or a reload of a
 * strip never is one) — loaded by a plain navigation (`navType` "navigate": not a reload, not Back
 * / Forward, nothing unreadable).
 */
export function bootOpenStamp(hostUrl: string, navType: unknown, desk: () => readonly DeskRowRef[]): DeskStamp | null {
  if (navType !== "navigate") return null;
  if (paramOf(splitUrl(stripHash(hostUrl)).query, TABS_PARAM) !== null) return null;
  const { tabs, active } = parseHostUrl(hostUrl);
  return deskOpenStamp(null, tabs[active], desk);
}

/** What a close ASKED FOR (⌘W, the strip's Delete) does to the tab at
 *  `index` of `count`: "close" any tab of the strip; on Home (0), "hold" —
 *  nothing happens, but the ask is answered, so ⌘W does not reach the
 *  window's own Close while tabs stand (owner, 2026-12-03) — and "window"
 *  only when Home is the only tab: the window's own Close, as before. */
export function closeAsk(index: number, count: number): "close" | "hold" | "window" {
  if (index > 0) return "close";
  return index === 0 && count > 1 ? "hold" : "window";
}

/** THE SHOWN TAB, KEPT IN VIEW (D1687; Firefox's and VS Code's strip): how far
 *  to scroll a strip whose visible run is `view` (its content box, viewport
 *  x) so the tab at `box` stands wholly inside it, `margin` px clear of an
 *  edge with more tabs past it. Negative scrolls back (left); 0 when it is in
 *  view already. A tab wider than the run lines its start up. */
export function revealDelta(view: { left: number; right: number }, box: { left: number; right: number }, margin = 0): number {
  const left = view.left + margin;
  const right = view.right - margin;
  if (box.left < left) return box.left - left;
  if (box.right > right) return Math.min(box.right - right, box.left - left);
  return 0;
}

/** Does the host at `hostUrl` show Home — the page the left sidebar's Fused
 *  icon stands for (owner, 2026-12-03)? Outside a host: is it Home. */
export function hostOnHome(hostUrl: string): boolean {
  return isHomeUrl(pageUrlOf(hostUrl));
}

/** The active tab's own URL for a host URL: the host URL minus `_tabs` and
 *  `_right` — what chrome comparing "the current page" must compare against. */
export function pageUrlOf(hostUrl: string): string {
  const parts = splitUrl(stripHash(hostUrl));
  const rawTabs = paramOf(parts.query, TABS_PARAM);
  if (rawTabs !== null) {
    const explicit = rawTabs.split(",").find((s) => s.startsWith(EXPLICIT_ACTIVE));
    if (explicit && !rawTabs.split(",").includes(ACTIVE_SLOT)) {
      try {
        const d = decodeURIComponent(explicit.slice(EXPLICIT_ACTIVE.length));
        if (d.startsWith("/") && !d.startsWith("//")) return d;
      } catch {
        /* fall through to the location itself */
      }
    }
  }
  return joinUrl({ ...parts, query: withoutParams(parts.query, [TABS_PARAM, RIGHT_PARAM, PINNED_PARAM]) });
}

/** What kind of page a tab shows — the strip's icon for it. */
export type TabKind =
  | "home"
  | "folder"
  | "file"
  | "app"
  | "canvas"
  | "models"
  | "community"
  | "tasks"
  | "bots"
  | "settings"
  | "newtab"
  | "git"
  | "web"
  | "page";

// The shell's own pages, by path: the name the page titles itself with (App's
// useDocumentTitle) and its kind. A tab that has not loaded yet (a reload
// mounts only the shown one) has no title to read, so the strip says this
// instead of a raw path segment. An entry ending in "/" is a prefix.
const ROUTES: readonly (readonly [string, string, TabKind])[] = [
  ["/marketplace", "Community", "community"],
  ["/marketplace/", "Community", "community"],
  ["/ai-models", "AI Models", "models"],
  ["/ai-models/", "AI Models", "models"],
  ["/preferences", "Preferences", "settings"],
  ["/templates", "Templates", "settings"],
  ["/claude-config", "Claude Code", "settings"],
  ["/skills", "Skills", "settings"],
  ["/monitor", "Monitor", "settings"],
  ["/apps", "Apps", "app"],
  ["/canvases", "Workbench Canvases", "canvas"],
  ["/explorer", "File Explorer", "folder"],
  ["/tasks", "Tasks", "tasks"],
  ["/bots", "Bots", "bots"],
  ["/bots/", "Bots", "bots"],
  [NEW_TAB_URL, "New tab", "newtab"],
  [BROWSER_URL, "Browser", "web"],
  // A browser profile's History page (D1743): the app's own page, never a
  // web tab (`isBrowserUrl`); it titles itself "History · <profile>".
  [HISTORY_PAGE, "History", "page"],
];

function routeOf(path: string): readonly [string, string, TabKind] | undefined {
  return ROUTES.find(([p]) => (p.endsWith("/") ? path.startsWith(p) : path === p));
}

/** The kind of page `url` names, from the URL alone. A folder and a file share
 *  the explorer's route, so the last segment decides: a dot in it reads as a
 *  file (a guess — the page knows; the strip only needs an icon). */
export function tabKind(url: string): TabKind {
  const { path } = splitUrl(url);
  if (path === "/" || path === HOME_URL) return "home";
  const route = routeOf(path);
  if (route) return route[2];
  if (path.startsWith("/apps/")) return "app";
  if (path.startsWith("/canvases/")) return "canvas";
  if (path.startsWith("/explorer/view/") || path.startsWith("/explorer/embed/")) {
    if (isLayoutSentinel(path)) return "page";
    const last = path.split("/").filter((s) => s.length > 0).pop() ?? "";
    return last.lastIndexOf(".") > 0 ? "file" : "folder";
  }
  return "page";
}

/** A TAB'S KIND ONCE ITS PAGE HAS SAID WHERE IT STANDS: for an explorer page
 *  the published place (remembered with the tab) settles what the URL can
 *  only guess — `data.v2` is a folder, `Makefile` a file. Any other page, or
 *  a tab that has not been shown yet, keeps the URL's answer. A GIT VIEW
 *  (`_mode=git`, a page of its own, WS-25) is "git" whatever it is the Git
 *  of: read off the tab's live URL, so a switch in place swaps the icon. */
export function tabKindOf(url: string, place: RailPlace | null | undefined): TabKind {
  if (isGitView(url)) return "git";
  const guess = tabKind(url);
  if ((guess === "file" || guess === "folder") && place && (place.kind === "file" || place.kind === "folder")) return place.kind;
  return guess;
}

/** The canvas a tab shows (`/canvases/<env>/<name>`), by name — what its
 *  initials tile (apps/canvases CanvasTile) is drawn from — else null: any
 *  other page, and the catalog, keep their kind's glyph. */
export function tabCanvasName(url: string): string | null {
  return canvasNameFromPath(splitUrl(url).path)?.name ?? null;
}

/** The page's own icon a tab of `kind` wears, or null for its kind's glyph:
 *  a Git view wears the Git glyph even where its folder is an app with an
 *  icon of its own (D1551). */
export function tabIconOf(kind: TabKind, icon: string | null): string | null {
  return kind === "git" ? null : icon;
}

/** The decoded last path segment of a URL (the file an explorer view shows),
 *  or null. */
export function urlFileLeaf(url: string): string | null {
  const last = splitUrl(url).path.split("/").filter((s) => s.length > 0).pop();
  if (!last) return null;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

const CANVAS_TITLE_PREFIX = "Canvas: ";

/**
 * A tab's strip label. The frame's own `document.title` wins (every route sets
 * one), minus the ` – <brand>` suffix the whole app appends — the strip is
 * inside the brand already. Fallbacks: "Home" for Home, a shell page's own
 * name, else `fallback` when given (a desk app's name for a tab on its entry
 * page whose frame has not titled itself yet, D1595), else the decoded last
 * path segment (`?path=`'s leaf for a runtime page).
 */
export function tabLabel(
  url: string,
  docTitle: string | null | undefined,
  brand: string,
  fallback?: string | null,
): string {
  const { path, query } = splitUrl(url);
  if (path === "/" || path === HOME_URL) return "Home";
  const t = (docTitle || "").trim();
  if (t) {
    const suffix = " – " + brand;
    let bare = t.endsWith(suffix) ? t.slice(0, -suffix.length) : t;
    // A canvas's title opens on "Canvas: " (App.tsx) — the strip's canvas
    // glyph already says it (owner, 2026-11-29: "remove the canvas name in
    // the tabheader"). The window title keeps it.
    if (tabKind(url) === "canvas" && bare.startsWith(CANVAS_TITLE_PREFIX)) bare = bare.slice(CANVAS_TITLE_PREFIX.length).trim();
    // The Bots page marks its title with what waits on the reader ("(2) ",
    // "? ", "● ", apps/bots lib/notify `updateTitle`): the window's title
    // keeps the mark, the Bots tab's label stays "Bots" (WS-50) — the strip
    // is no place for a count that changes under the pointer.
    if (tabKind(url) === "bots") bare = bare.replace(BOTS_TITLE_MARK, "");
    // An entry page's frame titles itself with the FILE's name ("index.html")
    // before the app's own <title> lands: with a desk app's name to show,
    // that interim title is no name (D1595 — the strip flashed it).
    if (bare && bare !== brand && !(fallback && bare === urlFileLeaf(url))) return bare;
  }
  // A browser tab before its page has a title: the site it is on.
  if (path === BROWSER_URL) return hostOf(webUrlOf(url)) ?? "Browser";
  const route = routeOf(path);
  if (route) return route[1];
  if (fallback) return fallback;
  if (path === "/render") {
    const file = new URLSearchParams(query).get("path");
    const leaf = file?.split("/").filter((s) => s.length > 0).pop();
    if (leaf) return leaf;
  }
  const last = path.split("/").filter((s) => s.length > 0).pop();
  if (!last) return brand;
  // A site file's tab says its site key, no extension (D1742).
  try {
    return siteLabel(decodeURIComponent(last));
  } catch {
    return last;
  }
}

// ---- the page the panel's chat marks (SPEC §56 WS-55) ----------------------

/** The two params that change WHICH DOCUMENT an explorer page shows: its mode
 *  (a file's preview and its Git view are two documents) and the git snapshot
 *  it is pinned to. Every other param is the page's own state (a sort, a
 *  scroll), not another document. */
const PAGE_DOC_PARAMS = ["_mode", "_snapshot"] as const;

/**
 * THE IDENTITY OF "THE DOCUMENT A NOTE'S ANCHORS BELONG TO", read off a tab's
 * url: its decoded path (`/` is Home), plus `_mode` and `_snapshot` — two modes
 * of one file are two keys, a sort is not. Where the query IS the page (a
 * non-SPA `/render?path=…`, the explorer's layout sentinels) the whole query
 * counts, as it does for `samePage`.
 *
 * ONE `?` IN A KEY, AND IT STARTS THE QUERY: a name holding a `?` (or a `%`)
 * keeps it percent-encoded, so a file NAMED `report.html?_mode=code` is not
 * `report.html` in its Code view (review, PR #2616). Every other character is
 * decoded, as before, so the keys of ordinary names did not change.
 */
export function annotatePageKey(url: string): string {
  const { path, query } = splitUrl(url);
  // A browser tab is the web page it shows (D1708): one key per site page,
  // never the shell route all browser tabs share; the view id is not part of
  // it, nor the `#hash` (a single-page site rewrites it as it goes: its notes
  // would move to "another page" mid-round). Its profile counts only when it
  // is not the default one (D1741): notes made before profiles keep matching.
  if (path === BROWSER_URL) {
    const web = webUrlOf(url);
    const own = profileOf(url);
    const profile = own && own !== defaultProfileId() ? own : null;
    return web ? browserPageUrl(web.split("#", 1)[0], { profile }) : BROWSER_URL;
  }
  const p = path === "/" || path === "" ? HOME_URL : decodePath(path).replace(/[%?]/g, (c) => (c === "%" ? "%25" : "%3F"));
  if (!isSpaUrl(url) || isLayoutSentinel(path)) return p + (query ? "?" + query : "");
  const q = new URLSearchParams(query);
  const kept = PAGE_DOC_PARAMS.flatMap((name) => {
    const v = q.get(name);
    return v ? [name + "=" + v] : [];
  });
  return p + (kept.length ? "?" + kept.join("&") : "");
}

/** THE PAGE A KEY IS, WHATEVER ITS VIEW: `annotatePageKey` without `_mode`
 *  (`_snapshot` stays — a commit is another document). The chat's own
 *  spelling of the rule is `ann/pages` `placeOf`; this module stays
 *  import-free of the chat. */
export function annotatePlaceKey(key: string): string {
  const q = key.indexOf("?");
  if (q === -1) return key;
  const kept = key
    .slice(q + 1)
    .split("&")
    .filter((kv) => kv !== "" && kv !== "_mode" && !kv.startsWith("_mode="));
  return key.slice(0, q) + (kept.length ? "?" + kept.join("&") : "");
}

/**
 * What the panel's chat is told about the page the active tab shows
 * (`ClaudeChat.annotatePage`): its key, the strip's label, a path for the
 * agent's benefit — what the page itself published (its file's path in
 * `fileModes`, else its rail place: the file, the folder, a canvas's local
 * clone folder) — and its kind. A file page also says which of its views is
 * on screen (`mode`: the page's published mode, else the url's `_mode`, by
 * its display name), and a canvas the node its workbench holds selected
 * (`node`), so a note made in Code view and one made in the Preview, or one
 * made with a node selected, can be told apart on the wire.
 *
 * `kind` "page" is a page with nothing to mark (Home, Settings, Tasks, a
 * folder listing, a Git view…), which the chat calls a system page.
 */
export function annotatePageOf(
  url: string,
  label: string,
  placeIn: RailPlace | null,
  published: { path?: string | null; mode?: string | null } | null,
): AnnPage {
  // The place settles what the url can only guess (`data.v2` is a folder),
  // and a Git view is a page of its own (WS-25), with nothing to mark.
  // A web tab's place is its profile folder (D1742): the page it shows is
  // still the web page, never that folder.
  const place = tabKind(url) === "web" ? null : placeIn;
  const tk = tabKindOf(url, place);
  const kind: AnnPage["kind"] =
    tk === "git"
      ? "page"
      : place?.kind === "canvas" || tk === "canvas"
        ? "canvas"
        : tk === "app" || (place?.kind === "folder" && place.word === "App")
          ? "app"
          : place?.kind === "file" || tk === "file"
            ? "file"
            : "page";
  const placePath =
    place?.kind === "file"
      ? place.file
      : place?.kind === "folder"
        ? place.dir
        : place?.kind === "canvas"
          ? place.dir
          : null;
  // NO_PLACE's sentinel dir (`\u0000`) is not a path.
  const path = published?.path || (placePath && placePath !== "\u0000" ? placePath : null);
  const out: AnnPage = { key: annotatePageKey(url), label, path, kind, url };
  if (kind === "file") {
    const m = published?.mode || new URLSearchParams(splitUrl(url).query).get("_mode");
    if (m) out.mode = modeTitle(m);
  }
  if (kind === "canvas" && place?.kind === "canvas" && place.file) out.node = nodeName(place.file);
  return out;
}

/**
 * THE OPEN TAB WHOSE PAGE IS `key`, or null (SPEC §56 WS-55): what a chip of
 * another page's note switches to. `tabs` carry each tab's CURRENT address;
 * the first in strip order wins, the active one first when two show the same
 * page (so the chip never "switches" away from where it already is).
 */
export function findTabByPageKey(
  tabs: Iterable<{ id: string; url: string }>,
  key: string,
  active?: string,
): string | null {
  let first: string | null = null;
  for (const t of tabs) {
    if (annotatePageKey(t.url) !== key) continue;
    if (t.id === active) return t.id;
    if (first === null) first = t.id;
  }
  return first;
}

/** THE OPEN TAB ON THE SAME PLACE AS `key` in another view (the file's Preview
 *  while the note was made in its Code view), or null: the door switches that
 *  tab's view rather than opening the file a second time. */
export function findTabByPlace(
  tabs: Iterable<{ id: string; url: string }>,
  key: string,
  active?: string,
): string | null {
  const place = annotatePlaceKey;
  let first: string | null = null;
  for (const t of tabs) {
    if (place(annotatePageKey(t.url)) !== place(key)) continue;
    if (t.id === active) return t.id;
    if (first === null) first = t.id;
  }
  return first;
}

/** THE UNSENT NOTES EACH PANEL CHAT MOUNT REPORTED, by its mount id (SPEC §56
 *  WS-55, D1568). Kept per mount, the hidden ones included, so a chat shown
 *  again is counted at once with what it last said — its report deduplicates
 *  on its own counts, and a report dropped while it was hidden never came
 *  again. Only the SHOWN mount's feed the tabs (`shownSeatNotes`). */
export type SeatNotes = Readonly<Record<string, Readonly<Record<string, number>>>>;

/** `mount` reported `counts`: the same object when nothing changed; an empty
 *  report (none left, or the mount gone) drops its entry. */
export function reportSeatNotes(was: SeatNotes, mount: string, counts: Readonly<Record<string, number>>): SeatNotes {
  const prev = was[mount];
  const keys = Object.keys(counts).filter((k) => counts[k] > 0);
  if (!keys.length) {
    if (!prev) return was;
    const next = { ...was };
    delete next[mount];
    return next;
  }
  if (prev) {
    const pk = Object.keys(prev);
    if (pk.length === keys.length && keys.every((k) => prev[k] === counts[k])) return was;
  }
  return { ...was, [mount]: Object.fromEntries(keys.map((k) => [k, counts[k]])) };
}

const NO_NOTES: Readonly<Record<string, number>> = {};

/** The counts the tabs wear: the shown chat mount's alone (none while the
 *  panel shows no chat). A chat kept hidden behind it is not the one a send
 *  would carry them from. */
export function shownSeatNotes(all: SeatNotes, shown: string | null): Readonly<Record<string, number>> {
  return (shown && all[shown]) || NO_NOTES;
}

/** Tab id → how many unsent notes its page holds (SPEC §56 WS-55): each tab's
 *  CURRENT address is keyed with `annotatePageKey` and looked up in the chat's
 *  per-page counts. Two tabs on one page both show the count. Only positive
 *  counts appear. */
export function tabNoteCounts(
  tabs: Iterable<{ id: string; url: string }>,
  counts: Readonly<Record<string, number>>,
): Map<string, number> {
  // BY PLACE, not by view: a note made in a file's Code view is still a note
  // on that tab while its Preview shows — a count that vanished on a view
  // switch read as the note having gone.
  const place = annotatePlaceKey;
  const byPlace = new Map<string, number>();
  for (const [key, n] of Object.entries(counts)) {
    if (n > 0) byPlace.set(place(key), (byPlace.get(place(key)) ?? 0) + n);
  }
  const out = new Map<string, number>();
  for (const t of tabs) {
    const n = byPlace.get(place(annotatePageKey(t.url)));
    if (n && n > 0) out.set(t.id, n);
  }
  return out;
}

/** The mark a page stamps on the content frame its notes point at
 *  (`apps/claude/ann/types` `ANN_TARGET_MARK`, spelled here so this module
 *  stays import-free of the chat). */
const ANN_TARGET_SELECTOR = "iframe[data-fused-annotate-target]";

interface TabFrameLike {
  isConnected: boolean;
  style: { visibility: string };
  contentDocument: Document | null;
}

/** How the host hides every tab but the shown one (TM-5, WorkspaceHost): it
 *  KEEPS ITS LAYOUT, so nothing inside it has a zero box to give it away. */
export const FRAME_HIDDEN_STYLE = { visibility: "hidden", contentVisibility: "hidden", pointerEvents: "none" } as const;
/** The one rule for "this tab frame is not hidden" (`FRAME_HIDDEN_STYLE`). */
export const frameShown = (frame: { style: { visibility: string } }) => frame.style.visibility !== "hidden";

// A HIDDEN TAB HOLDS ITS SIZE (2026-12-03). Every kept frame is as big as the
// tabs' box (`.ws-frame`, 100% of `.ws-frames`), so every change of that box —
// the window resized, the panel's seam dragged, the panel opened, the sidebar
// folded — was a new viewport for EVERY tab's page at once: a style and
// layout pass in each, on each frame of the gesture, all on this window's one
// main thread (measured: nine tabs, ~50 ms a resize step, the Tasks tab alone
// 25). `content-visibility` skips a hidden frame's paint, not that. So a
// hidden frame is pinned to the pixel size it had (`holdFrameSize`); only the
// shown one follows the box live. Once the box has stood still for
// FRAME_HOLD_SETTLE_MS the hidden ones are brought to its size one at a time
// (`framesToSync`, FRAME_HOLD_STEP_MS apart), so a tab shown later is already
// laid out at the size it is shown at; one shown sooner follows the box from
// that frame on (WorkspaceHost), as it always did.
export interface FrameSize {
  w: number;
  h: number;
}
export const FRAME_HOLD_SETTLE_MS = 200;
export const FRAME_HOLD_STEP_MS = 40;

interface SizedFrame {
  style: { width: string; height: string };
}

// The size each frame was last pinned to, by frame. Kept here and not read
// back off `style.width`: a fractional size (a zoomed window) is written as
// one string and serialised by the browser as another, and a compare of the
// two said "not there yet" for ever — the same frame re-pinned every step,
// the ones after it never reached (CodeRabbit, #2650).
const heldSizes = new WeakMap<object, FrameSize>();

/** Pin `frame` to `size`, whatever its box does. */
export function holdFrameSize(frame: SizedFrame, size: FrameSize): void {
  frame.style.width = size.w + "px";
  frame.style.height = size.h + "px";
  heldSizes.set(frame, { w: size.w, h: size.h });
}

/** Let `frame` follow its box again (the stylesheet's 100%). */
export function releaseFrameSize(frame: SizedFrame): void {
  heldSizes.delete(frame);
  if (frame.style.width) frame.style.width = "";
  if (frame.style.height) frame.style.height = "";
}

/** Is `frame` pinned to exactly `size`? */
export function frameHeldAt(frame: SizedFrame, size: FrameSize): boolean {
  const held = heldSizes.get(frame);
  return !!held && frame.style.width !== "" && held.w === size.w && held.h === size.h;
}

/** The hidden frames to bring to `size`, in strip order: each tab in `order`
 *  that is not `active`, has a frame, and is not already at that size. */
export function framesToSync<F extends SizedFrame>(
  order: readonly string[],
  active: string,
  frames: { get(id: string): F | undefined },
  size: FrameSize,
): string[] {
  return order.filter((id) => {
    if (id === active) return false;
    const f = frames.get(id);
    return !!f && !frameHeldAt(f, size);
  });
}

/** The tab's frame while it is the one ON SCREEN — connected and not hidden
 *  (`frameShown`) — else null. A hidden tab's page is never what the panel's
 *  chat marks or photographs (WS-55). */
export function shownTabFrame<F extends TabFrameLike>(frame: F | null | undefined): F | null {
  if (!frame || !frame.isConnected || !frameShown(frame)) return null;
  return frame;
}

/** Duck-typed: the element is the TAB's realm's, and tests hand in plain
 *  objects. */
interface BoxLike {
  tagName?: string;
  getClientRects?: () => { length: number };
  getBoundingClientRect?: () => { width: number; height: number };
}

/** The element is laid out on screen with some size. Under a `display: none`
 *  ancestor it has no client rects; a kept, hidden section's frame has a zero
 *  box. An element that cannot say is taken at its word. */
function isDisplayed(el: BoxLike): boolean {
  try {
    if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) return false;
    if (typeof el.getBoundingClientRect === "function") {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** The content frame the shown tab's page marked for notes, or null: no tab,
 *  a hidden one (its frames keep their boxes, so only `frameShown` on the
 *  tab's own frame can tell), a document not readable (mid-navigation), nothing marked.
 *  NEVER A FRAME THAT IS NOT ON SCREEN (review, PR #2616): a page that keeps a
 *  marked frame mounted behind another of its sections (the app page's
 *  Overview under Tasks or Files) would aim the chat's pins and camera at
 *  pixels nobody can see — a marked frame with no box is passed over. */
export function markedFrameIn(frame: TabFrameLike | null | undefined): HTMLIFrameElement | null {
  const shown = shownTabFrame(frame);
  if (!shown) return null;
  try {
    const doc = shown.contentDocument;
    if (!doc) return null;
    const all: ArrayLike<BoxLike | null> =
      typeof doc.querySelectorAll === "function"
        ? (doc.querySelectorAll(ANN_TARGET_SELECTOR) as unknown as ArrayLike<BoxLike>)
        : [doc.querySelector(ANN_TARGET_SELECTOR) as unknown as BoxLike | null];
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      // `tagName`, not `instanceof`: the element is the TAB's realm's.
      if (el && el.tagName === "IFRAME" && isDisplayed(el)) return el as unknown as HTMLIFrameElement;
    }
    return null;
  } catch {
    return null;
  }
}

/** A tab frame's live `pathname+search`, or null (not loaded, cross-origin,
 *  gone). Duck-typed so it stays DOM-free at import. */
export function readFrameLoc(frame: { contentWindow: Window | null } | null | undefined): string | null {
  try {
    const loc = frame?.contentWindow?.location;
    if (!loc || loc.href === "about:blank") return null;
    return loc.pathname + loc.search;
  } catch {
    return null;
  }
}

// ---- the right panel (SPEC §56 WS-14…) -------------------------------------

/** What the right panel shows — the host URL's `_right`, decoded. Claude's
 *  chats and a file's other mode: the Tasks page and the Bots page are tabs
 *  (WS-49, WS-50; owner, 2026-12-01: the panel "will only open Claude
 *  chats"). */
export type RightView =
  | { kind: "chat"; file: string; query: string }
  /** `rev`: the git snapshot the tab shows (`_snapshot`); absent = live. */
  | { kind: "mode"; mode: string; file: string; rev?: string };

/** The chat params a chat door may carry into the panel: the ones that name
 *  WHICH conversation (and how to open it), never the page's own. `model` and
 *  `effort` are the run's own picks (appLanding `appLandingUrl`): the panel
 *  chat's pills open on what the turn ran with. */
export const CHAT_DOOR_PARAMS = ["session_id", "queued", "backend", "run", "msg", "model", "effort"] as const;

function decodeArg(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

/**
 * The `_right` value, decoded. Every argument is `encodeURIComponent`-ed (which
 * always escapes `:`), so `:` only ever separates. Junk (an unknown kind, a
 * missing or undecodable argument) is null: the panel is closed.
 */
export function parseRight(raw: string | null | undefined): RightView | null {
  if (!raw) return null;
  const parts = raw.split(":");
  const args = parts.slice(1).map(decodeArg);
  if (args.some((a) => a === null)) return null;
  const a = args as string[];
  switch (parts[0]) {
    // `tasks…` and `bots…` (the panel's Tasks and Bots views, gone since each
    // became a tab, WS-49, WS-50) are junk here, as any unknown kind; the
    // host turns an old URL's into that tab first (`adoptLegacyRight`).
    case "chat":
      if (a.length !== 2 || !a[0]) return null;
      return { kind: "chat", file: a[0], query: a[1].replace(/^\?/, "") };
    // `git:<path>` (the panel's Git, gone since Git became a page mode in
    // the tab, WS-25) is junk now, as any unknown kind: an old host URL
    // carrying it opens with the panel closed.
    case "mode":
      if ((a.length !== 2 && a.length !== 3) || !a[0] || !a[1]) return null;
      return a[2] ? { kind: "mode", mode: a[0], file: a[1], rev: a[2] } : { kind: "mode", mode: a[0], file: a[1] };
    default:
      return null;
  }
}

/** …and back (`parseRight`'s inverse). */
export function encodeRight(view: RightView): string {
  const e = encodeURIComponent;
  switch (view.kind) {
    case "chat":
      return "chat:" + e(view.file) + ":" + e(view.query.replace(/^\?/, ""));
    case "mode":
      return "mode:" + e(view.mode) + ":" + e(view.file) + (view.rev ? ":" + e(view.rev) : "");
  }
}

/** Does `b` show what `a` shows? Two chats are the same conversation on the
 *  same file — their other params (`split`, …) are the chat's own state, not
 *  another chat. A `run` that `b` names counts (a canvas's fix opens its run
 *  on a Claude home that names none, WS-35) — and a chat opened on a run soon
 *  names the SESSION that run became instead (`adopted`, the host's record of
 *  it): asking for that run again is asking for the chat on screen. Opening
 *  what already shows does nothing. */
export function sameRight(
  a: RightView | null,
  b: RightView | null,
  adopted?: (run: string) => string | undefined,
): boolean {
  if (!a || !b) return a === b;
  if (a.kind === "chat" && b.kind === "chat") {
    const pa = new URLSearchParams(a.query);
    const pb = new URLSearchParams(b.query);
    if (a.file !== b.file) return false;
    const run = pb.get("run") || "";
    const aRun = pa.get("run") || "";
    const session = pa.get("session_id") || "";
    // `b` names only a run: `a` is that run, or the session it became.
    if (run && !pb.get("session_id") && !pb.get("queued")) {
      return run === aRun || (!!session && adopted?.(run) === session);
    }
    // With no session, the agent a door names is part of what it opens (a
    // home on another agent is another view), and a door naming no run is
    // not the run-only chat on screen (+ opens the home over it).
    const backend = pb.get("backend") || "";
    return (
      session === (pb.get("session_id") || "") &&
      (pa.get("queued") || "") === (pb.get("queued") || "") &&
      (run ? run === aRun : !!session || !aRun) &&
      (!!session || !backend || backend === (pa.get("backend") || ""))
    );
  }
  return encodeRight(a) === encodeRight(b);
}

/** THE PANEL'S EMPTY HOME FOLLOWS THE ACTIVE TAB (owner, 2026-12-07: "if
 *  right side is in new chat switch it here as well, because it is empty
 *  chat. if there is a task then don't switch"). The `_right` that puts a
 *  home showing another file's on `home` (its other params kept), else null:
 *  a task chat (a session, a queued entry, a run), a mode or a closed panel
 *  stays as it is. */
export function homeFollowsTab(right: string | null, home: string): string | null {
  const v = parseRight(right);
  if (v?.kind !== "chat" || !home || v.file === home) return null;
  if (!blankChat(v.query)) return null;
  return encodeRight({ ...v, file: home });
}

/** A chat view's query names no task: no session, no queued entry and no run
 *  (a first send shows its run before a session id exists). */
export function blankChat(query: string): boolean {
  const q = new URLSearchParams(query.replace(/^\?/, ""));
  return !(q.get("session_id") || q.get("queued") || q.get("run"));
}

/** A chat's own param write that turns a run into its session (`run=R` gone,
 *  `session_id=S` there): `[R, S]`, else null. The host keeps the pairs so a
 *  later door on that run finds the chat it became (`sameRight`). */
export function adoptedRun(prevQuery: string, nextQuery: string): [string, string] | null {
  const prev = new URLSearchParams(prevQuery);
  const next = new URLSearchParams(nextQuery);
  const run = prev.get("run") || "";
  const session = next.get("session_id") || "";
  if (!run || prev.get("session_id") || !session) return null;
  return [run, session];
}

/** The query of a chat view, reduced to the door params present and
 *  non-empty, in `CHAT_DOOR_PARAMS` order. */
export function chatDoorQuery(query: string): string {
  const params = new URLSearchParams(query.replace(/^\?/, ""));
  const out = new URLSearchParams();
  for (const k of CHAT_DOOR_PARAMS) {
    const v = params.get(k);
    if (v) out.set(k, v);
  }
  return out.toString();
}

/** A chat view's session, or null. */
export function rightSession(view: RightView | null): string | null {
  if (!view || view.kind !== "chat") return null;
  return new URLSearchParams(view.query).get("session_id") || null;
}

/** THE TASK CHAT THE PANEL SHOWS, as the host tells its tabs (WS-49: the
 *  Tasks tab marks that row): a chat view's session, else the entry a
 *  not-yet-run chat waits as. Null for every other view, a Claude home, and
 *  a closed panel. */
export function panelChatOf(view: RightView | null): { sessionId: string | null; queued: string | null } | null {
  if (!view || view.kind !== "chat") return null;
  const q = new URLSearchParams(view.query);
  const sessionId = q.get("session_id") || null;
  const queued = q.get("queued") || null;
  return sessionId || queued ? { sessionId, queued } : null;
}

/**
 * THE PANEL BESIDE THE TABS OR OVER THEM (WS-17): side by side while the row,
 * less the rail, holds the tabs' floor and the panel's; else the panel is a
 * drawer over the whole row (less the rail), since it has no seam there.
 */
export function panelLayout(rowW: number, railW: number, leftMin: number, panelMin: number): { overlay: boolean; width: number } {
  const room = Math.max(0, rowW - railW);
  if (room >= leftMin + panelMin) return { overlay: false, width: panelMin };
  return { overlay: true, width: room };
}

/**
 * THE TASK KEY THE PANEL'S CHAT HOLDS OPEN (WS-33, task-open-read): the row
 * whose session it shows (a run task's key need not be its session id), else
 * the session id itself; a chat that has not run yet (`queued=`) is its
 * `pending:<entry>` row. Null for a Claude home with no conversation.
 */
export function chatHoldKey(
  sessionId: string | null,
  queued: string | null,
  rows: readonly { key: string; session_id?: string | null }[],
): string | null {
  if (sessionId) return rows.find((r) => r.session_id === sessionId)?.key ?? sessionId;
  return queued ? PENDING_KEY_PREFIX + queued : null;
}

/** Where a URL belongs in a workspace (WS-15): the right panel, the right
 *  panel once the host has found the canvas task by its session, or the
 *  left (the tab rules). */
export type NavPlace =
  | { side: "left" }
  // `both`: the door asked for its FILE on the left too, not only the chat in
  // the panel (`_pane=both`; Recent chats' press, Akshil 2026-12-22). An
  // in-app open of such a door splits like a fresh arrival (`splitArrival`):
  // the file as a tab, the chat beside it — the two the rail opens by hand
  // (`showPlaceTab` + `openChat`). Absent on every other chat door, so none of
  // them moves the left side.
  | { side: "right"; view: RightView; both?: boolean }
  | { side: "session"; sessionId: string; query: string };

const EXPLORER_VIEW = "/explorer/view";

/** The fs path an `/explorer/view/…` path names (router's own codec, DOM-free). */
function fsPathOfViewPath(path: string): string | null {
  if (path !== EXPLORER_VIEW && !path.startsWith(EXPLORER_VIEW + "/")) return null;
  const segs = path.slice(EXPLORER_VIEW.length).split("/").filter((s) => s.length > 0);
  const out: string[] = [];
  for (const s of segs) {
    const d = decodeArg(s);
    if (d === null) return null;
    out.push(d);
  }
  return out.length ? rootedFsPath(out.join("/")) : null;
}

/**
 * A rail place that came back out of `history.state` (the host remembers each
 * tab's published place there, WS-27), or null when it is not one: the entry
 * is the reader's own, but a shape check costs nothing and a half-written
 * place would list the wrong tasks.
 */
export function asRailPlace(x: unknown): RailPlace | null {
  if (!x || typeof x !== "object") return null;
  const p = x as Record<string, unknown>;
  const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  const optStr = (v: unknown) => v === undefined || v === null || typeof v === "string";
  if (p.kind === "folder" && str(p.dir)) {
    return { kind: "folder", dir: p.dir, ...(str(p.word) ? { word: p.word } : {}), ...(str(p.file) ? { file: p.file } : {}) };
  }
  if (p.kind === "file" && str(p.file) && optStr(p.dir)) {
    return { kind: "file", file: p.file, dir: (p.dir as string | null | undefined) ?? null };
  }
  if (
    p.kind === "canvas" &&
    isEnvSlug(p.env) &&
    str(p.name) &&
    optStr(p.dir) &&
    optStr(p.file)
  ) {
    return {
      kind: "canvas",
      env: p.env as WorkbenchEnv,
      name: p.name,
      dir: (p.dir as string | null | undefined) ?? null,
      ...(str(p.file) ? { file: p.file } : {}),
    };
  }
  return null;
}

/**
 * WHERE A TAB'S RAIL WOULD STAND, read off its URL alone (SPEC §56 WS-27): the
 * stand-in for a tab whose page has never published in this window (a pasted
 * URL; after a reload the host remembers what each page last said). An app page is its folder; a canvas page its canvas (no clone
 * dir known); an explorer page its folder, or — the last segment read as a
 * file, `tabKind`'s guess — the file in its parent folder. Anything else has
 * no place (null).
 */
export function placeOfUrl(url: string): RailPlace | null {
  const { path } = splitUrl(url);
  const app = appPathFromPath(path);
  if (app !== null) return { kind: "folder", dir: app, word: "App" };
  const canvas = /^\/canvases\/([a-z][a-z0-9-]{1,30})\/([A-Za-z0-9_]+)$/.exec(path);
  if (canvas) return { kind: "canvas", env: canvas[1] as WorkbenchEnv, name: canvas[2], dir: null };
  if (!path.startsWith(EXPLORER_VIEW + "/") || isLayoutSentinel(path)) return null;
  const fsPath = fsPathOfViewPath(path);
  if (fsPath === null || fsPath.startsWith("s3://")) return null;
  if (tabKind(url) !== "file") return { kind: "folder", dir: fsPath };
  const cut = fsPath.lastIndexOf("/");
  return { kind: "file", file: fsPath, dir: cut > 0 ? fsPath.slice(0, cut) : null };
}

/**
 * A BROWSER TAB'S PLACE AS THE RAIL READS IT (D1816, SPEC BT-42): its site is
 * its folder. `place` is what its page said (the profile folder and the site's
 * file), `site` the site file the server named for a tab whose page is not
 * loaded. A blank tab or a start page has no site; the attached chat is read
 * off the address. Any other tab's place comes back as it is.
 */
export function webTabPlace(url: string, place: RailPlace | null, site?: string | null): RailPlace | null {
  if (!isBrowserUrl(url)) return place;
  const said = place?.kind === "folder" ? place : null;
  const dir = said?.dir ?? site?.slice(0, site.lastIndexOf("/"));
  if (!dir) return place;
  return { kind: "folder", dir, file: blankLike(url) ? null : (site ?? said?.file ?? null), web: { chat: chatOf(url) } };
}

/**
 * Where `url` (same-origin path+query) opens in a workspace:
 *   - a chat door (`/explorer/view/<p>?…_side=claude…`, what every taskHref /
 *     chatUrl / chatPaneUrl builds) → the panel's chat on `<p>` with the door
 *     params;
 *   - a canvas page naming a `session_id` (a canvas task's door) → the panel,
 *     once the host finds the task by that session;
 *   - anything else → the left — the Tasks and the Bots page too, each a tab
 *     of its own (WS-49, WS-50), and Git: `_mode=git` is the page's own mode
 *     in a tab (WS-25); an old link's `_side=git` is read as it
 *     (`gitSideAsMode`).
 */
export function classifyNav(url: string): NavPlace {
  const { path, query } = splitUrl(url);
  const params = new URLSearchParams(query);
  const fsPath = fsPathOfViewPath(path);
  if (fsPath !== null) {
    // `_mode=claude` asks for the file's Claude mode (a listing row's Open
    // With, the install page's "Ask Claude about this file", an old link):
    // in a workspace that chat lives in the panel.
    if (params.get("_side") === "claude" || params.get("_mode") === "claude") {
      const both = params.get("_pane") === "both";
      return { side: "right", view: { kind: "chat", file: fsPath, query: chatDoorQuery(query) }, ...(both ? { both: true } : {}) };
    }
    return { side: "left" };
  }
  if (path.startsWith("/canvases/") && path.split("/").filter(Boolean).length === 3) {
    const sid = params.get("session_id");
    // `query`: the door's own params (the session, and a `msg`, `run`,
    // `model`… beside it), for the panel chat the host opens on that task.
    if (sid) return { side: "session", sessionId: sid, query: chatDoorQuery(query) };
  }
  return { side: "left" };
}

/**
 * AN OLD HOST URL'S `_right` NAMING A PANEL VIEW THAT IS A TAB NOW, as that
 * tab's address: the panel's Tasks (WS-49) — `tasks` the page, `tasks:<key>`
 * that task's chat (`?peek=`), `tasks:<key or empty>:<folder>…` seeded
 * (`?seed=`) — and the panel's Bots (WS-50) — `bots` the page,
 * `bots:<url under /bots>` that page of it. Null for any other value, a
 * malformed one included (it was junk then too).
 */
export function legacyRightUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const parts = raw.split(":");
  if (parts[0] !== "tasks" && parts[0] !== "bots") return null;
  const args = parts.slice(1).map(decodeArg);
  if (args.some((a) => a === null)) return null;
  if (parts[0] === "bots") {
    if (args.length > 1) return null;
    const url = args[0] || BOTS_PREFIX;
    return isPlainPath(url) && isBotsUrl(url) ? url : null;
  }
  const [peek, ...seed] = args as string[];
  if (seed.some((p) => !isAbsoluteDir(p))) return null;
  return tasksPageUrl({ seed, peek: peek || null });
}

/**
 * A HOST URL NAMING A PANEL VIEW THAT IS A TAB NOW (`legacyRightUrl`): a
 * boot, a Back into an entry written before Tasks or Bots became a tab, a
 * stored link. It comes up as that tab instead — the one already in the
 * strip (`sameTab`), on that address, or a new one at the end — shown (the
 * reader was looking at it), with the panel closed. Tabs before it keep
 * their indices. Any other URL as it is.
 */
export function adoptLegacyRight(parsed: ParsedHost): ParsedHost {
  const url = legacyRightUrl(parsed.right);
  if (url === null) return parsed;
  const tabs = parsed.tabs.slice();
  const at = tabs.findIndex((u) => !isHomeUrl(u) && sameTab(u, url));
  if (at === -1) {
    tabs.push(url);
    return { tabs, active: tabs.length - 1, right: null, pinned: parsed.pinned };
  }
  // A bare `/bots` only shows the Bots tab, as an open of it does
  // (`planOpen`): the tab keeps the bot it is on.
  if (!(isBotsUrl(url) && botsPage(url) === BOTS_PREFIX && splitUrl(url).query === "")) tabs[at] = url;
  return { tabs, active: at, right: null, pinned: parsed.pinned };
}

/**
 * A RESTORED STRIP HOLDS ONE TAB OF EACH OWN-TAB PAGE (WS-49, WS-50): a host
 * URL naming two Tasks tabs or two Bots tabs (hand-made, an old strip) keeps
 * one of each — the active one when it is one of them, else the first — and
 * drops the rest. `kept` is each surviving tab's index in `parsed`, for the
 * history entry's per-tab arrays (ids, titles, places). A strip with at most
 * one of each comes back as it was (the same tabs, every index kept).
 */
export function oneOwnTabEach(parsed: ParsedHost): ParsedHost & { kept: number[] } {
  const keepOf = new Map<OwnTabKind, number>();
  parsed.tabs.forEach((u, i) => {
    const kind = isHomeUrl(u) ? null : ownTabKind(u);
    if (!kind) return;
    if (!keepOf.has(kind) || i === parsed.active) keepOf.set(kind, i);
  });
  const kept: number[] = [];
  parsed.tabs.forEach((u, i) => {
    const kind = isHomeUrl(u) ? null : ownTabKind(u);
    if (!kind || keepOf.get(kind) === i) kept.push(i);
  });
  if (kept.length === parsed.tabs.length) return { ...parsed, kept };
  return {
    tabs: kept.map((i) => parsed.tabs[i]),
    active: Math.max(0, kept.indexOf(parsed.active)),
    right: parsed.right,
    pinned: kept.filter((i) => i < parsed.pinned).length,
    kept,
  };
}

/**
 * A BACK/FORWARD INTO AN OLD ENTRY NAMING THE PANEL'S BOTS (`adoptLegacyRight`)
 * whose Bots tab is a live one, standing on `live`: the page of Bots that tab
 * must go to — the entry's own (`adopted`), by the open rules, when it names a
 * bot or sub-page the tab is not on — else null: a bare `bots` keeps the bot
 * the tab is on, and a Tasks entry keeps the live Tasks tab as it stands
 * (D1554).
 */
export function legacyBotsDestination(live: string, adopted: string): string | null {
  if (!isBotsUrl(adopted) || !isBotsUrl(live)) return null;
  const plan = planOpen([HOME_URL, live], adopted);
  return plan.kind === "activate" && plan.navigate ? adopted : null;
}

/** A query segment's name and value, read DECODED, as URLSearchParams reads
 *  them (`_side=%63laude` is a chat door too). */
function readSegment(seg: string): { name: string; value: string } {
  const decode = (raw: string): string => {
    try {
      return decodeURIComponent(raw.replace(/\+/g, " "));
    } catch {
      return raw;
    }
  };
  const eq = seg.indexOf("=");
  return { name: decode(eq === -1 ? seg : seg.slice(0, eq)), value: decode(eq === -1 ? "" : seg.slice(eq + 1)) };
}

/**
 * `_side=git` ON AN EXPLORER VIEW — a link stored while Git was a side pane (a
 * favourite, a restored window, a pasted address); every door in the app
 * builds `_mode=git` — as a workspace reads it: the page in its Git mode,
 * `_mode=git` in the `_side`'s place (a `_mode` it named goes). Git is a page
 * mode in a tab, never a pane (WS-25). Every other url comes back as it is;
 * every other segment is kept byte for byte.
 */
export function gitSideAsMode(url: string): string {
  const parts = splitUrl(url);
  if (fsPathOfViewPath(parts.path) === null) return url;
  const segs = querySegments(parts.query);
  const at = segs.findIndex((s) => {
    const { name, value } = readSegment(s);
    return name === "_side" && value === "git";
  });
  if (at === -1) return url;
  const query = segs
    .flatMap((s, i) => {
      if (i === at) return ["_mode=git"];
      const { name } = readSegment(s);
      return name === "_side" || name === "_mode" ? [] : [s];
    })
    .join("&");
  return joinUrl({ ...parts, query });
}

/**
 * A TAB BOOTING ON A CHAT DOOR (WS-25): `/explorer/view/<p>?_side=claude
 * &session_id=…` (or `_mode=claude`) names a chat the page does not draw in a
 * workspace. `right` is what the panel should show, and `keep` the tab's URL
 * without the door and its params; a URL naming no chat is kept as it is
 * (`right` null) — but for a `_side=git`, kept as the page's Git mode
 * (`gitSideAsMode`).
 *
 * A CANVAS TASK'S DOOR (`/canvases/<env>/<name>?session_id=…`, WS-34) is
 * split the same way: the tab keeps the canvas without the door's params
 * (the `session_id`, and a `msg`, `run`, `model`… beside it) — the canvas
 * page draws no chat, and a session left on its URL would name that task as
 * on screen for as long as the tab lives. `right` is null
 * there: which file that chat runs on is the task row's to say, and the host
 * finds it by the session (`classifyNav`'s `session`).
 */
export function splitArrival(url: string): { keep: string; right: RightView | null } {
  const place = classifyNav(url);
  const parts = splitUrl(url);
  if (place.side === "session") {
    const query = querySegments(parts.query)
      .filter((s) => !(CHAT_DOOR_PARAMS as readonly string[]).includes(readSegment(s).name))
      .join("&");
    return { keep: joinUrl({ ...parts, query }), right: null };
  }
  if (place.side !== "right" || place.view.kind !== "chat" || !fsPathOfViewPath(parts.path)) {
    return { keep: gitSideAsMode(url), right: null };
  }
  // Read DECODED, as `classifyNav` read them; every other segment is kept
  // byte for byte.
  const drop = (seg: string): boolean => {
    const { name, value } = readSegment(seg);
    if (name === "_side" || name === "_mode") return value === "claude";
    // `_pane=both` is the door's split intent, spent once it has split; it has
    // no business on the file tab's own URL (Akshil 2026-12-22).
    if (name === "_pane") return value === "both";
    return (CHAT_DOOR_PARAMS as readonly string[]).includes(name);
  };
  const query = querySegments(parts.query).filter((s) => !drop(s)).join("&");
  return { keep: gitSideAsMode(joinUrl({ ...parts, query })), right: place.view };
}

/**
 * THE PAGE A FAVOURITE OPENS. A bookmark is a page, and one saved while the
 * chat was a pane of its page still names that chat (`_side=claude
 * &session_id=…`): opened as stored, it would bring the panel up on that old
 * chat at every click. So a favourite opens — and is armed, and marked, on —
 * the URL a tab keeps of it (`splitArrival`'s `keep`): no chat door and none
 * of its params, a `_side=git` as the page's Git mode, a canvas without a
 * task's `session_id`. The stored URL is never rewritten; any other URL comes
 * back as it is.
 */
export function favouritePageUrl(url: string): string {
  return splitArrival(url).keep;
}

// ---- the native app's bot tile (WS-50) ----------------------------------------

/**
 * THE BOT TILE IN A HOST (WS-50). The native app's Dock and launcher show a
 * bot by firing `fused:bots-open` (`BOTS_OPEN_EVENT`) in the top document of
 * a window whose address is on the Bots page (mac_window.py `show_bot`) — in
 * a workspace that is the HOST, which mirrors the Bots tab's address but has
 * no Bots page to hear it. Unheard, the native side would rewrite the
 * window's own address to the bot's, and the host's `_tabs` and `_right`
 * with it. So the host takes every such event (`preventDefault`: handled)
 * and opens the Bots tab on that bot by the open rules (`open`); an id that
 * names no bot opens the Bots page itself. Returns the listener.
 */
export function botsOpenListener(open: (url: string) => void): (e: Event) => void {
  return (e) => {
    const id = (e as CustomEvent<{ id?: unknown } | null | undefined>).detail?.id;
    e.preventDefault();
    open(typeof id === "string" && isBotId(id) ? botHref(id) : BOTS_PREFIX);
  };
}

// ---- a tab's own armed bookmark (WS-38) ---------------------------------------

/** The bookmark a tab follows, as plain data. */
export interface TabArm {
  id: string;
  url: string;
}

/** What the host holds of it: the arm, and the DOCUMENT that said it (a
 *  frame keeps its window across a navigation, never its document — the
 *  rule a published rail place follows). */
export interface HeldTabArm<D> {
  doc: D | null;
  arm: TabArm;
}

/**
 * A TAB SAID WHAT IT FOLLOWS: `said` is its arm (`{ id, url }`, from another
 * realm — anything else, null included, means it let go), `doc` the document
 * that said it. Answers what the host holds next: the new record, `null` (the
 * tab follows nothing), or `"same"` when nothing changed (no re-render).
 */
export function nextTabArm<D>(was: HeldTabArm<D> | undefined, doc: D | null, said: unknown): HeldTabArm<D> | null | "same" {
  const a = said as { id?: unknown; url?: unknown } | null | undefined;
  if (a && typeof a === "object" && typeof a.id === "string" && typeof a.url === "string" && a.id && a.url) {
    if (was && was.doc === doc && was.arm.id === a.id && was.arm.url === a.url) return "same";
    return { doc, arm: { id: a.id, url: a.url } };
  }
  return was ? null : "same";
}

/** The arm of the document a frame holds NOW: one an earlier document said
 *  (a reload, another page loaded whole) is nobody's. */
export function liveTabArm<D>(held: HeldTabArm<D> | undefined, docNow: D | null): TabArm | null {
  if (!held || held.doc === null || held.doc !== docNow) return null;
  return held.arm;
}

/**
 * A BOOKMARK'S ARM WAITING ON THE HOP THAT CARRIES IT TO ITS TAB (WS-38). The
 * arm is that hop's and no other's:
 *   - `hop` a number: the hop was handed to the tab's own router, which says
 *     how it ended (`settlePendingArm`) — it went, or the page's leave guard
 *     refused it. `load`: it leaves by a whole-document load (a `/render`
 *     page), so "went" is not yet "arrived";
 *   - `hop` null: it rides a whole-document load — a new tab, a frame with no
 *     router, a numbered load that went — and arrives at the tab's next
 *     location (`landPendingArms`).
 */
export interface PendingArm {
  arm: TabArm;
  hop: number | null;
  load: boolean;
}

const armPath = (url: string): string => url.split(/[?#]/, 1)[0];

/**
 * A NUMBERED HOP SETTLED. Refused: its arm goes, and only its (another hop
 * still being asked about keeps its own). Went by the router: the tab stands
 * on the page now (`loc`, its location; null when it cannot be read) and the
 * arm is delivered if that is the bookmark's page. Went by a full load: the
 * arm waits for the new document. A number nothing waits on changes nothing.
 */
export function settlePendingArm(
  list: readonly PendingArm[],
  hop: number,
  ok: boolean,
  loc: string | null,
): { left: PendingArm[]; deliver: TabArm | null } {
  const at = list.findIndex((p) => p.hop === hop);
  if (at === -1) return { left: list.slice(), deliver: null };
  const mine = list[at];
  const left = list.filter((_, i) => i !== at);
  if (!ok) return { left, deliver: null };
  if (mine.load) return { left: [...left, { arm: mine.arm, hop: null, load: false }], deliver: null };
  return { left, deliver: loc !== null && armPath(loc) === armPath(mine.arm.url) ? mine.arm : null };
}

/**
 * THE TAB'S LOCATION WAS READ (a load, a change): every arm riding a
 * whole-document load is spent — the last one whose page this is gets
 * delivered — and the numbered ones wait for their own word.
 */
export function landPendingArms(list: readonly PendingArm[], loc: string): { left: PendingArm[]; deliver: TabArm | null } {
  let deliver: TabArm | null = null;
  for (const p of list) if (p.hop === null && armPath(loc) === armPath(p.arm.url)) deliver = p.arm;
  return { left: list.filter((p) => p.hop !== null), deliver };
}

/** A NEW DOCUMENT IN THE FRAME: a numbered hop's router went with the old
 *  one and will never say how it ended — its arm goes. */
export function reloadPendingArms(list: readonly PendingArm[]): PendingArm[] {
  return list.filter((p) => p.hop === null);
}


// ---- the tab strip (TabStrip) ---------------------------------------------------

/** A tab's content box (px, its padding and border aside) at or under which
 *  its label is hidden once it no longer fits: the tab is its icon alone.
 *  The icon (14px), the gap (6px) and room for less than one letter (owner,
 *  2026-12-10: "it doesn't show text when it has less than 3 characters'
 *  space … even if it has space it should show 1 character"; it was 40px,
 *  which hid two or three letters that fit). */
export const TAB_LABEL_MIN = 26;
/** Chrome's own cutoff (`Tab::kMinimumContentsWidthForCloseButtons = 68`,
 *  chrome/browser/ui/views/tabs/tab.h: "when the content's width of the tab
 *  shrinks to below this size we should hide the close button on inactive
 *  tabs. Any smaller and they're too easy to hit on accident"): an INACTIVE
 *  tab SHRUNK until its content box is narrower than this shows no × under
 *  the pointer (owner, 2026-12-04: "when tabs are too small … when chrome
 *  has cutoff of the 'x' we have same cutoff"). The shown tab keeps its × at
 *  any width, as Chrome's does. */
export const TAB_CLOSE_MIN = 68;

/** WHAT A TAB SHOWS AT ITS WIDTH (TabStrip marks the tab with it; the rules
 *  are workspace.css's). `content`: the tab's content box (px); `clipped`:
 *  its label does not fit in it — the bar is full and the tab shrunk (or its
 *  name is past the cap). Both marks are a SHRUNK tab's only: a short name
 *  standing whole in its own small tab keeps its label and its × under the
 *  pointer, as before (owner: "cross icon only show up when we hover over
 *  the tab, like it did before"). `iconOnly`: the label goes. `tight`: too
 *  narrow for an inactive tab's × (Chrome's cutoff). */
export function tabFit(content: number, clipped: boolean): { iconOnly: boolean; tight: boolean } {
  return { iconOnly: clipped && content <= TAB_LABEL_MIN, tight: clipped && content < TAB_CLOSE_MIN };
}

/** THE TAB WIDTH THE CHEVRON COMES UP AT (D1680; Akshil, 2026-12-14: "when
 *  tab size reaches 120px we show the chevron … between tab and +"). */
export const TAB_FULL_AT = 120;
/** What the chevron takes from the tabs as it comes up between the last tab
 *  and the + (its 24px, and the + standing 2px past it; workspace.css
 *  `.is-full`) — and gives back as it goes. */
export const CHEVRON_TAKE = 26;
/** How far past the line the share must stand before the chevron goes: a
 *  width sitting on the line does not flip on a sub-pixel. */
export const TAB_FULL_SLACK = 2;

/** IS THE TAB BAR FULL (D1680; TabStrip `full`: the chevron, the icon-only
 *  Ask AI). `shrunk`: the width of every tab the bar has shrunk below its
 *  own name (unpinned, not Home). The bar shares its room among those
 *  equally, so they stand at one width, the share; full once the share is
 *  `TAB_FULL_AT` or less. A full bar LETS GO only when the share would still
 *  be past the line with the chevron's `CHEVRON_TAKE` handed back — each
 *  shrunk tab's part of it, a lower bound (a tab that grows back to its name
 *  leaves more for the rest) — or once no tab is shrunk. So the chevron
 *  coming up never makes the bar not full, nor its going full again: no
 *  flicker on the line, on opening or closing a tab or a window resize. */
export function stripFull(was: boolean, shrunk: readonly number[]): boolean {
  if (shrunk.length === 0) return false;
  const share = Math.max(...shrunk);
  if (!was) return share <= TAB_FULL_AT + 0.5;
  return share + CHEVRON_TAKE / shrunk.length <= TAB_FULL_AT + TAB_FULL_SLACK;
}

/** The tabs a TAB SEARCH query names (the strip's chevron, TabSearch; owner,
 *  2026-12-04), in strip order: every word of the query in the tab's label
 *  (what the strip shows), case aside. An empty query names every tab. */
export function searchTabs<T extends { label: string }>(tabs: readonly T[], query: string): T[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter((w) => w.length > 0);
  if (!words.length) return tabs.slice();
  return tabs.filter((t) => {
    const label = t.label.toLowerCase();
    return words.every((w) => label.includes(w));
  });
}

// ---- a new tab's "Switch to tab" rows (NewTab, WS-44) -------------------------

/** The open tabs a new tab's query names, in strip order: every word of the
 *  query in the tab's label (what the strip shows), case aside. Not another
 *  new tab (nothing to switch to there); an empty query names none. */
export function matchOpenTabs<T extends { label: string; url: string }>(tabs: readonly T[], query: string): T[] {
  if (!query.trim()) return [];
  return searchTabs(
    tabs.filter((t) => !isNewTabUrl(t.url)),
    query,
  );
}

// ---- the shared pins (SPEC §56 WS-58, D1593) ----------------------------------
//
// ONE PIN LIST FOR EVERY WINDOW (owner, 2026-12-05): the `pinned_tabs` pref,
// each a page's same-origin path+query, Home never listed (it is every
// strip's tab 0). Every window's strip is Home, then the shared pins in their
// order, then that window's own tabs.

/** How many pins the shared list keeps (shell/prefs.py MAX_PINNED_TABS). */
export const MAX_SHARED_PINS = 50;
/** …and how long one may be (shell/prefs.py MAX_PINNED_TAB_URL). */
export const MAX_PIN_URL = 8 * 1024;

/** May `url` stand in the shared pin list: a plain same-origin path
 *  (`isPlainPath`), not Home, not a mangled `_tabs` list (`isTabsListUrl`:
 *  one stored before the fix is dropped on load), no longer than the server
 *  keeps. */
export function isPinnableUrl(url: unknown): url is string {
  return (
    typeof url === "string" && url.length <= MAX_PIN_URL && isPlainPath(url) && !isHomeUrl(url) && !isTabsListUrl(url)
  );
}

/** A change of the shared pins, as the server applies it (shell/prefs.py
 *  `apply_pin_op`; api.ts `PinOp`): exact strings. */
export type SharedPinOp =
  | { op: "add"; url: string; index: number }
  | { op: "remove" | "order" | "merge"; urls: string[] };

/** `cur` after `op`, exactly as the server answers it — what a window shows
 *  while its own change is on its way (then cleaned, `cleanPins`). */
export function applyPinOp(cur: readonly string[], op: SharedPinOp): string[] {
  const out = Array.from(new Set(cur)).filter(isPinnableUrl);
  if (op.op === "add") {
    if (!isPinnableUrl(op.url) || out.includes(op.url) || out.length >= MAX_SHARED_PINS) return out;
    out.splice(Math.max(0, Math.min(op.index, out.length)), 0, op.url);
    return out;
  }
  const urls = op.urls.filter(isPinnableUrl);
  if (op.op === "remove") return out.filter((u) => !urls.includes(u));
  if (op.op === "merge") {
    for (const u of urls) if (!out.includes(u) && out.length < MAX_SHARED_PINS) out.push(u);
    return out;
  }
  const wanted = Array.from(new Set(urls)).filter((u) => out.includes(u));
  const seats = out.flatMap((u, i) => (wanted.includes(u) ? [i] : []));
  seats.forEach((seat, k) => (out[seat] = wanted[k]));
  return out;
}

/** The list's own spelling of the pin on `url`'s page (`samePin`), else
 *  `url` itself: a pin switched to another mode in place is still that pin,
 *  and the server matches exact strings. */
export function pinSpelling(list: readonly string[] | null, url: string): string {
  return list?.find((u) => samePin(u, url)) ?? url;
}

/** The shared-list ops that MIGRATE a retired `_panel` pin (`from`) to where
 *  its frame redirected (`to`, a landing `panelPinLanding` let stand): the
 *  landing in at its seat, then its stored spellings out — just out when the
 *  list pins that page already. None when the list does not hold it. The
 *  start folder of an unreadable layout matches no pin strictly
 *  (`samePinnedPage`), so left as stored, the next reconcile would put the
 *  sentinel back. The add goes first, so the server never holds neither
 *  spelling between the two; a FULL list has no seat for it, so there the
 *  sentinel goes first. */
export function panelPinMigration(
  list: readonly string[] | null,
  spellings: readonly string[],
  from: string,
  to: string,
): SharedPinOp[] {
  if (!list || !PANEL_SENTINEL.test(splitUrl(from).path) || !isPinnableUrl(to)) return [];
  const at = list.findIndex((u) => samePinnedPage(u, from));
  if (at < 0) return [];
  const remove: SharedPinOp = { op: "remove", urls: [...new Set([list[at], from, ...spellings])] };
  if (list.some((u, i) => i !== at && samePinnedPage(u, to))) return [remove];
  const add: SharedPinOp = { op: "add", url: to, index: at };
  return list.length < MAX_SHARED_PINS ? [add, remove] : [remove, add];
}

/** `list` as a shared pin list: pinnable urls only (`isPinnableUrl`), one per
 *  page (`samePin`, the first kept), in order, capped. */
export function cleanPins(list: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const u of list) {
    if (out.length >= MAX_SHARED_PINS) break;
    if (!isPinnableUrl(u) || isBrowserPageOff(u)) continue;
    const url = stripHash(u);
    if (out.some((p) => samePin(p, url))) continue;
    out.push(url);
  }
  return out;
}

/** THE BOOT MERGE (WS-58): pins named by a window's own URL (`_pinned` of a
 *  restored session, a bookmarked or copied URL) join the shared list — the
 *  shared order kept, the missing ones appended in the URL's order. A
 *  browser pin on a page the list does not name is one of the list's own that
 *  browsed on (the URL keeps where it is, not which pin it is), as long as the
 *  list has one no other tab accounts for. */
export function mergePins(shared: readonly string[], extra: readonly string[]): string[] {
  const free = shared.filter((p) => isBrowserUrl(p) && !extra.some((u) => samePin(p, u))).length;
  let drifted = 0;
  const add = extra.filter((u) => !isBrowserUrl(u) || shared.some((p) => samePin(p, u)) || ++drifted > free);
  return cleanPins([...shared, ...add]);
}

/** A tab of a strip, as the pin rules read it. */
export interface PinTab {
  id: string;
  url: string;
  pinned: boolean;
  /** The shared pin a pinned BROWSER tab is (its `url` moves as it browses);
   *  absent until known, and on every other tab. */
  pin?: string | null;
}

/** The address a pinned tab is known by in the shared list. */
export function pinKey(t: Pick<PinTab, "url" | "pin">): string {
  return t.pin ?? t.url;
}

/** A pinned slot after a reconcile: a tab of the strip kept (or promoted
 *  from the normal group), or a new tab on a pin's url. */
export type PinSlot = { id: string } | { url: string };

export interface PinReconcile {
  /** The pins, in the shared order. */
  pins: PinSlot[];
  /** The window's own (unpinned) tabs, in their order. */
  normals: string[];
  /** Pinned tabs no shared pin names any more (unpinned or closed in another
   *  window): the caller closes them — or, on a traversal, keeps them as
   *  normal tabs (`WorkspaceHost`). */
  orphans: string[];
}

/**
 * A STRIP BROUGHT TO THE SHARED PINS (WS-58). `tabs`: the strip AFTER Home
 * (tab 0 is never a pin of the list). Each shared pin takes the strip's
 * pinned tab on that page (`samePin` of its `pinKey`: a pin switching its own
 * modes is still that pin; a browser pin, wherever it browsed), else — a
 * browser pin — a pinned browser tab that is no known pin yet (a reload), in
 * strip order, else the strip's own tab already on that page by the open
 * rules (`planOpen` — one tab per page, the Tasks tab, a canvas…),
 * which becomes the pin, else a new tab on it. What is left: the pinned ones
 * are orphans, the rest the window's own tabs.
 */
export function reconcilePins(tabs: readonly PinTab[], shared: readonly string[]): PinReconcile {
  const used = new Set<string>();
  const pins: PinSlot[] = [];
  const own = shared.map((url) => {
    const t = tabs.find((x) => x.pinned && !used.has(x.id) && samePin(url, pinKey(x)));
    if (t) used.add(t.id);
    return t;
  });
  shared.forEach((url, i) => {
    let hit = own[i];
    if (!hit && isBrowserUrl(url)) hit = tabs.find((t) => t.pinned && !t.pin && !used.has(t.id) && isBrowserUrl(t.url));
    if (!hit) {
      const free = tabs.filter((t) => !t.pinned && !used.has(t.id));
      const plan = planOpen(
        free.map((t) => t.url),
        url,
      );
      if (plan.kind === "activate") hit = free[plan.index];
    }
    if (hit) {
      used.add(hit.id);
      pins.push({ id: hit.id });
    } else pins.push({ url });
  });
  return {
    pins,
    normals: tabs.filter((t) => !t.pinned && !used.has(t.id)).map((t) => t.id),
    orphans: tabs.filter((t) => t.pinned && !used.has(t.id)).map((t) => t.id),
  };
}

/** The tab to show once the shown one (`order[index]`) is gone with others:
 *  its nearest survivor to the right, else to the left (a close's own rule,
 *  `neighborAfterClose`). Null when none survives. */
export function survivorNear(order: readonly string[], index: number, alive: (id: string) => boolean): string | null {
  for (let i = index + 1; i < order.length; i++) if (alive(order[i])) return order[i];
  for (let i = index - 1; i >= 0; i--) if (alive(order[i])) return order[i];
  return null;
}

// ---- dragging a tab (SPEC §56 WS-59) ------------------------------------------

/** How far a press travels before it is a drag, not a click (px). */
export const DRAG_SLOP = 5;

/** A press on a tab that may become a drag. */
export interface DragPress {
  pointerId: number;
  startX: number;
  moved: boolean;
}

/**
 * WHAT A POINTER MOVE DOES TO A PRESS (TabStrip): "ignore" — another
 * pointer; "end" — the primary button is no longer down (it was released
 * where the tab never heard it: over a frame, outside the window), so the
 * press is over — a drag drops where it stands, as any release — and a
 * later hover never lifts anything;
 * "wait" — still a click; "lift" — it has travelled `DRAG_SLOP`, it is a
 * drag from now on; "move" — a drag goes on.
 */
export function pressMove(p: DragPress, e: { pointerId: number; clientX: number; buttons: number }): "ignore" | "end" | "wait" | "lift" | "move" {
  if (e.pointerId !== p.pointerId) return "ignore";
  if ((e.buttons & 1) === 0) return "end";
  if (p.moved) return "move";
  return Math.abs(e.clientX - p.startX) < DRAG_SLOP ? "wait" : "lift";
}

/**
 * WHERE A DRAGGED TAB MAY LAND (Chrome's rules): `from` and `to` are strip
 * indices of `count` tabs whose first `pinned` are pinned (Home, tab 0,
 * included). Home never moves and nothing goes before it; a pin moves among
 * the pins, any other tab among the others — a drop past the boundary stops
 * at its own group's edge (a drag never pins or unpins).
 */
export function clampReorder(count: number, pinned: number, from: number, to: number): number {
  if (from <= 0 || from >= count) return from;
  const [lo, hi] = from < pinned ? [1, pinned - 1] : [Math.max(1, pinned), count - 1];
  return Math.max(lo, Math.min(hi, to));
}

/** `list` with the item at `from` moved to `to` (a copy). */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const out = list.slice();
  if (from < 0 || from >= out.length || to < 0 || to >= out.length || from === to) return out;
  const [item] = out.splice(from, 1);
  out.splice(to, 0, item);
  return out;
}

/** A tab's resting box along the strip (px): its left edge and its width. */
export interface DragBox {
  left: number;
  width: number;
}

/**
 * WHERE A DRAGGED TAB IS DRAWN AND THE SLOT IT STANDS OVER (Chrome's tab
 * drag; owner, 2026-12-06). `boxes` are its group's resting boxes left to
 * right, `from` its own index, `dx` how far the pointer has travelled since
 * the press, `limit` the right edge the strip still shows (a full strip
 * clips its last tabs), `start` its left one (the window's tabs' run,
 * scrolled, has tabs out past it; D1687). DRAWN: the pointer 1:1, kept
 * within its group and the strip shown. THE SLOT: a neighbour gives way once the dragged tab's
 * LEADING EDGE passes the neighbour's middle (its right edge going right,
 * its left edge going left) — so a 36px pin swaps at half a pin, not a whole
 * one; and held against either end of its group the tab takes that end's
 * slot, whatever the widths (a wide tab stopped over a narrow last one, a
 * last tab the strip clips).
 */
export function dragPlace(
  boxes: readonly DragBox[],
  from: number,
  dx: number,
  limit = Infinity,
  start = -Infinity,
): { dx: number; to: number } {
  const me = boxes[from];
  const last = boxes.length - 1;
  if (!me || last < 1) return { dx: 0, to: from };
  const lo = Math.min(0, Math.max(boxes[0].left, start) - me.left);
  const hi = Math.max(0, Math.min(boxes[last].left + boxes[last].width, limit) - (me.left + me.width));
  const at = Math.max(lo, Math.min(hi, dx));
  // A pull against an end (a tab the strip clips has no travel left, `hi`
  // 0: any rightward pull is against it); a tab that has not moved stays.
  if (dx > 0 && dx >= hi) return { dx: at, to: last };
  if (dx < 0 && dx <= lo) return { dx: at, to: 0 };
  const left = me.left + at;
  const right = left + me.width;
  const mid = (b: DragBox) => b.left + b.width / 2;
  let to = from;
  for (let i = from + 1; i <= last && right >= mid(boxes[i]); i++) to = i;
  if (to !== from) return { dx: at, to };
  for (let i = from - 1; i >= 0 && left <= mid(boxes[i]); i--) to = i;
  return { dx: at, to };
}

/** How far tab `i` of the group slides while the tab at `from` is dragged
 *  over slot `to`: one step (the dragged tab's width and the gap) toward the
 *  hole it leaves, for every tab between; 0 for the rest. */
export function dragShift(i: number, from: number, to: number, step: number): number {
  if (from < to && i > from && i <= to) return -step;
  if (to < from && i >= to && i < from) return step;
  return 0;
}

/**
 * BACK AND FORWARD NEVER UNDO A DRAG (owner, 2026-12-06): `entry` is the
 * strip a traversal lands on (ids, in the entry's order); the ids it shares
 * with the `live` strip take the seats they have in it, but in the live
 * order. A tab only the entry names (one the traversal brings back) keeps
 * its seat. Membership and the shown tab follow the entry; the order the
 * reader dragged does not.
 */
export function keepLiveOrder(live: readonly string[], entry: readonly string[]): string[] {
  const shared = new Set(entry.filter((id) => live.includes(id)));
  const inLive = live.filter((id) => shared.has(id));
  let k = 0;
  return entry.map((id) => (shared.has(id) ? inLive[k++] : id));
}

// ---- reopening a closed tab (SPEC §56 WS-61) ----------------------------------

/** A closed tab, as the recently closed list keeps it. */
export interface ClosedTab {
  url: string;
  /** Its strip index when it closed (Home 0). */
  index: number;
  pinned: boolean;
}

export type ReopenPlan =
  /** The page is already in the strip (the open rules): that tab is shown. */
  | { kind: "activate"; index: number }
  /** A tab of the window's own on the page becomes the pin, at `at`. */
  | { kind: "promote"; index: number; at: number }
  /** A new tab at strip index `at`, pinned or not. */
  | { kind: "insert"; at: number; pinned: boolean };

/**
 * WHERE A REOPENED TAB GOES, in the strip `urls` (Home at 0, the first
 * `pinned` pinned, Home included): back at its old index, clamped into its
 * own group — a pin among the pins, any other among the window's own tabs.
 * A page the strip already shows is never opened twice: a pin that still
 * stands (`samePin`) or any tab the open rules find (`planOpen`) is
 * shown instead — but a closed PIN found as a normal tab is pinned again.
 * `keys`: each tab's `pinKey` (a pinned browser tab's `url` is where it
 * browsed). A closed browser pin on a page that is another pin's now, which
 * shows something else, comes back as an ordinary tab: one pin per page.
 */
export function planReopen(urls: readonly string[], pinned: number, tab: ClosedTab, keys: readonly string[] = urls): ReopenPlan {
  const pins = Math.max(1, Math.min(pinned, urls.length));
  if (isHomeUrl(tab.url)) return { kind: "activate", index: 0 };
  if (tab.pinned) {
    const pin = keys.findIndex((u, i) => i > 0 && i < pins && samePin(tab.url, u));
    if (pin !== -1 && samePin(tab.url, urls[pin])) return { kind: "activate", index: pin };
    if (pin !== -1 && isBrowserUrl(tab.url)) return { kind: "insert", at: Math.max(pins, Math.min(urls.length, tab.index)), pinned: false };
    if (pin !== -1) return { kind: "activate", index: pin };
    const at = Math.max(1, Math.min(pins, tab.index));
    const plan = planOpen(urls.slice(pins), tab.url);
    if (plan.kind === "activate") return { kind: "promote", index: pins + plan.index, at };
    return { kind: "insert", at, pinned: true };
  }
  const plan = planOpen(urls, tab.url);
  if (plan.kind === "activate") return { kind: "activate", index: plan.index };
  return { kind: "insert", at: Math.max(pins, Math.min(urls.length, tab.index)), pinned: false };
}
