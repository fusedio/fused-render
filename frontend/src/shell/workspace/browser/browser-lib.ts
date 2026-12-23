// BROWSER TABS, THE PURE HALF (SPEC §58): the `/browser` page's address codec,
// what the address field turns typed text into, what it shows, and the
// geometry the host's occlusion scan reports to native. DOM-free, so bun can
// test it.
//
// A leaf: workspace-lib reads the web url of a tab from here, so nothing here
// imports workspace-lib (its `BROWSER_URL` is this `BROWSER_PAGE`, a test
// says so).
import { isProfileId } from "@platform/lib/browser-native";

export { isProfileId, PROFILE_ID_RE } from "@platform/lib/browser-native";

/** The shell page a browser tab holds (workspace-lib `BROWSER_URL`). */
export const BROWSER_PAGE = "/browser";
/** The page's query param naming the web page. */
export const WEB_URL_PARAM = "url";
/** …the one naming the browser profile the tab belongs to (D1741, BT-15):
 *  missing or unknown = the default profile. */
export const PROFILE_PARAM = "profile";
/** …the chat the tab is attached to (D1742, BT-16). */
export const CHAT_PARAM = "chat";
/** …and the one naming a view native already made for it (a popup with a
 *  live opener): the page adopts that id instead of making one. */
export const ADOPT_PARAM = "_v";
/** …the one marking a START PAGE (BT-14, D1740): a new tab's automatic first
 *  load, never a visit. The page drops it at the first navigation the reader
 *  makes; a reload or a restore of a tab still carrying it is a start page. */
export const START_PARAM = "start";

/** WHERE A NEW BROWSER TAB OPENS (BT-14, D1740; owner: "by default we should
 *  open in google.com"): every door that makes a new tab by hand opens this,
 *  through `startPageUrl`. */
export const START_PAGE_URL = "https://www.google.com/";

const VIEW_ID = /^[A-Za-z0-9_-]{1,40}$/;
/** A chat's session id as a tab url carries it. */
const CHAT_ID = /^[A-Za-z0-9_-]{1,80}$/;

/** Is `url` an http(s) address (the only kind a web view is ever given)? */
export function isWebUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/** What a `/browser` tab url carries besides its web page. */
export interface BrowserPageOpts {
  /** The profile (D1741); dropped when not a profile id. */
  profile?: string | null;
  /** The attached chat (D1742). */
  chat?: string | null;
  /** A view native already made, for the page to adopt. */
  adopt?: string | null;
  /** The tab is a start page (`START_PARAM`); only with a web page. */
  start?: boolean;
}

/** The `/browser` page on `webUrl` (null: a blank browser tab), in `profile`,
 *  attached to `chat`, adopting native's view `adopt`, marked a start page —
 *  each only when given and well formed. */
export function browserPageUrl(webUrl: string | null, opts?: BrowserPageOpts): string {
  const q: string[] = [];
  if (webUrl) q.push(WEB_URL_PARAM + "=" + encodeURIComponent(webUrl));
  const profile = opts?.profile;
  if (isProfileId(profile)) q.push(PROFILE_PARAM + "=" + profile);
  if (opts?.chat && CHAT_ID.test(opts.chat)) q.push(CHAT_PARAM + "=" + encodeURIComponent(opts.chat));
  if (opts?.adopt && VIEW_ID.test(opts.adopt)) q.push(ADOPT_PARAM + "=" + encodeURIComponent(opts.adopt));
  if (opts?.start && webUrl) q.push(START_PARAM + "=1");
  return BROWSER_PAGE + (q.length ? "?" + q.join("&") : "");
}

function splitTabUrl(tabUrl: string): { path: string; query: string } {
  const noHash = tabUrl.split("#", 1)[0];
  const q = noHash.indexOf("?");
  return { path: q === -1 ? noHash : noHash.slice(0, q), query: q === -1 ? "" : noHash.slice(q + 1) };
}

function rawParam(query: string, name: string): string | null {
  for (const seg of query.split("&")) {
    if (seg.startsWith(name + "=")) return seg.slice(name.length + 1);
  }
  return null;
}

function decoded(raw: string | null): string | null {
  if (raw === null) return null;
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return null;
  }
}

/** The web page a `/browser` tab url names (path+query, or a full url), or
 *  null: another page, no `url`, or one that is not http(s). */
export function webUrlOf(tabUrl: string): string | null {
  let path: string;
  let query: string;
  try {
    // A full url (a frame's location.href) or a path+query.
    const u = new URL(tabUrl, "http://x.invalid");
    path = u.pathname;
    query = u.search.slice(1);
  } catch {
    ({ path, query } = splitTabUrl(tabUrl));
  }
  if (path !== BROWSER_PAGE) return null;
  const url = decoded(rawParam(query, WEB_URL_PARAM));
  if (!isWebUrl(url)) return null;
  // Canonical (a space becomes %20): native loads only an address with no
  // raw space or control character in it.
  try {
    return new URL(url).href;
  } catch {
    return null;
  }
}

/** The query of `tabUrl` when it is the `/browser` page (a full url or a
 *  path+query), else null. */
function browserQuery(tabUrl: string): string | null {
  try {
    const u = new URL(tabUrl, "http://x.invalid");
    return u.pathname === BROWSER_PAGE ? u.search.slice(1) : null;
  } catch {
    return null;
  }
}

/** The view id a `/browser` tab url asks its page to adopt, or null. */
export function adoptIdOf(tabUrl: string): string | null {
  const query = browserQuery(tabUrl);
  if (query === null) return null;
  const id = decoded(rawParam(query, ADOPT_PARAM));
  return id && VIEW_ID.test(id) ? id : null;
}

/** What the field loads for text that is no address (the omnibox's search row
 *  too): the query follows, encoded. */
export const WEB_SEARCH_PREFIX = "https://www.google.com/search?q=";

/** The profile a `/browser` tab url names (D1741), or null: none, or not a
 *  well-formed id (either reads as the default profile). */
export function profileOf(tabUrl: string): string | null {
  const query = browserQuery(tabUrl);
  if (query === null) return null;
  const id = decoded(rawParam(query, PROFILE_PARAM));
  return isProfileId(id) ? id : null;
}

/** The chat a `/browser` tab url is attached to (D1742), or null. */
export function chatOf(tabUrl: string): string | null {
  const query = browserQuery(tabUrl);
  if (query === null) return null;
  const id = decoded(rawParam(query, CHAT_PARAM));
  return id && CHAT_ID.test(id) ? id : null;
}

/** WHAT A TAB'S FOLDER IS ASKED FOR ONCE PER (D1816): the page's host, and on
 *  a search engine whether it is a search or its front page (the profile's
 *  folder) or another page of it, say Maps (the site's). Null: no web page.
 *  Only when to ask again; the folder is the server's answer. */
export function homeKeyOf(webUrl: string | null | undefined): string | null {
  if (!isWebUrl(webUrl)) return null;
  const { host, pathname } = new URL(webUrl);
  const bare = host.toLowerCase().replace(/^www\./, "");
  const engine = /^(google\.[a-z.]+|bing\.com|duckduckgo\.com|search\.yahoo\.com)$/.test(bare);
  return host.toLowerCase() + (engine && ["/", "/search", "/webhp", "/url"].includes(pathname) ? " search" : "");
}

/** Is `tabUrl` a START PAGE (`START_PARAM`, D1740): a `/browser` tab on a
 *  web page whose automatic first load the reader has not moved on from? */
export function isStartPage(tabUrl: string): boolean {
  const query = browserQuery(tabUrl);
  return query !== null && rawParam(query, START_PARAM) === "1" && webUrlOf(tabUrl) !== null;
}

/** A NEW BROWSER TAB, as every door makes one (D1740): the start page in
 *  `profile` (none: the default one), marked so its first load is no visit. */
export function startPageUrl(profile?: string | null): string {
  return browserPageUrl(START_PAGE_URL, { profile, start: true });
}

/** WHAT A BLANK BROWSER TAB BECOMES when its page mounts (BT-2, D1740): a
 *  `/browser` tab with no web page — saved before the start page, reopened,
 *  a profile switch on one, any door that still builds a blank address — is
 *  the start page, its profile and chat kept. Null: not the `/browser` page,
 *  one on a web page already, or one adopting a view native made (a popup or
 *  sign-in window opened blank, about to set its own location: it stays
 *  blank). */
export function blankStartUrl(tabUrl: string): string | null {
  if (browserQuery(tabUrl) === null || webUrlOf(tabUrl) !== null || adoptIdOf(tabUrl) !== null) return null;
  return browserPageUrl(START_PAGE_URL, { profile: profileOf(tabUrl), chat: chatOf(tabUrl), start: true });
}

/** Does a browser tab on `tabUrl` count as BLANK for what replaces a blank
 *  tab (a web chat's door, a picked app): no web page, or a start page the
 *  reader has not moved on from (D1740). */
export function blankLike(tabUrl: string): boolean {
  return webUrlOf(tabUrl) === null || isStartPage(tabUrl);
}

/** What a `/browser` tab url keeps when its page moves on (the page's own
 *  `replaceState`, a reopen, a restore, a profile switch): its profile, its
 *  chat and its start mark — never the spent `_v`. The page itself drops the
 *  start mark when the reader navigates. */
export function keptOf(tabUrl: string): BrowserPageOpts {
  return { profile: profileOf(tabUrl), chat: chatOf(tabUrl), start: isStartPage(tabUrl) };
}

/** The profile a tab is IN: its own, else `defaultId` (the store's default
 *  profile; null while unknown). */
export function tabProfile(tabUrl: string, defaultId: string | null): string | null {
  return profileOf(tabUrl) ?? defaultId;
}

/** ARE TWO BROWSER TAB URLS THE SAME PAGE (D1741)? The same web page (both
 *  blank counts) in the same profile — a missing profile is `defaultId`'s.
 *  The attached chat, an adopted view and the start mark never count. */
export function sameBrowserPage(a: string, b: string, defaultId: string | null): boolean {
  if (browserQuery(a) === null || browserQuery(b) === null) return false;
  return webUrlOf(a) === webUrlOf(b) && tabProfile(a, defaultId) === tabProfile(b, defaultId);
}

// A scheme the field must never hand a web view (anything but http/https).
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(:\d{1,5})?([/?#].*)?$/;

function validIpv4(m: RegExpMatchArray): boolean {
  return [m[1], m[2], m[3], m[4]].every((o) => Number(o) <= 255);
}

/** The address a parsed url string is, when it parses as http(s). */
function asWeb(candidate: string): string | null {
  try {
    const u = new URL(candidate);
    if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) return null;
    return u.href;
  } catch {
    return null;
  }
}

/**
 * WHAT THE ADDRESS FIELD LOADS for typed `input`: a full http(s) url as it
 * is; a local address (`localhost`, an IPv4, `[::1]`, with a port or path; a
 * bare host with a port) over http; anything else with a dot and no space
 * over https; any other text
 * a web search. Never another scheme (`javascript:`, `file:`, `data:` …):
 * such text is searched for, not loaded. Empty: null.
 */
export function normalizeAddress(input: string): string | null {
  const text = input.trim();
  if (!text) return null;
  const search = WEB_SEARCH_PREFIX + encodeURIComponent(text);
  if (/^https?:\/\//i.test(text)) return asWeb(text) ?? search;
  if (/\s/.test(text)) return search;
  const lower = text.toLowerCase();
  if (/^localhost(:\d{1,5})?([/?#].*)?$/.test(lower) || /^\[[0-9a-f:.]+\](:\d{1,5})?([/?#].*)?$/.test(lower)) {
    return asWeb("http://" + text) ?? search;
  }
  const ip = text.match(IPV4);
  if (ip) return validIpv4(ip) ? (asWeb("http://" + text) ?? search) : search;
  // A bare host WITH A PORT (`devbox:8080/x`) is a dev server on the local
  // network: over http, as loopback is. (Without the port it is a word.)
  if (/^[a-z0-9-]+:\d{1,5}([/?#].*)?$/i.test(text)) return asWeb("http://" + text) ?? search;
  // `example.com:8080/x` reads as a scheme `example.com:` to the URL parser;
  // a host with a port is still an address. Any other `scheme:` is not.
  if (SCHEME.test(text) && !/^[a-z0-9.-]+\.[a-z0-9-]+:\d{1,5}([/?#].*)?$/i.test(text)) return search;
  const host = text.split(/[/?#]/, 1)[0].replace(/:\d{1,5}$/, "");
  if (host.includes(".") && !host.startsWith(".") && !host.endsWith(".")) return asWeb("https://" + text) ?? search;
  return search;
}

/** What the field shows at rest for a web url: the url as it is, minus a
 *  trailing lone `/` (`https://example.com/` reads `https://example.com`), and
 *  minus any `user:password@` — `https://www.paypal.com@evil.example/` is
 *  evil.example and must not read as paypal (Chrome drops it too). Only the
 *  display: what is loaded and kept is the url itself. */
export function displayUrl(url: string | null | undefined): string {
  if (!url) return "";
  let out = url;
  try {
    const u = new URL(url);
    if ((u.protocol === "http:" || u.protocol === "https:") && (u.username || u.password)) {
      u.username = "";
      u.password = "";
      out = u.href;
    }
    if (u.pathname === "/" && !u.search && !u.hash && out.endsWith("/")) return out.slice(0, -1);
  } catch {
    /* shown as it is */
  }
  return out;
}

/** WHAT THE FIELD SHOWS AT REST: where the view really is, as it last said
 *  (`reported`, any scheme) — never the last web address once the view has
 *  left it, or a page that sends its popup to `about:blank` (or a `blob:`)
 *  and draws a sign-in form there would keep the real site's name in the
 *  field. A web url reads as `displayUrl`; anything else verbatim; nothing
 *  yet, or the `about:blank` of a tab that never had a web url (`hadWeb`), as
 *  empty. */
export function fieldAddress(reported: string | null | undefined, hadWeb: boolean): string {
  if (!reported) return "";
  if (isWebUrl(reported)) return displayUrl(reported);
  if (reported === "about:blank" && !hadWeb) return "";
  return reported;
}

/** The host name a tab is labelled by before its page has a title. */
export function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const h = new URL(url).hostname;
    return h ? h.replace(/^www\./, "") : null;
  } catch {
    return null;
  }
}

// ---- where the keyboard goes when the frame gets it -------------------------

/** What the page does when its frame's window takes the focus (the host
 *  handed it back, a tab switch, a menu closed over it):
 *   - "field": a blank tab still wants its address field (from mount until
 *     the reader acts) and the field does not have it;
 *   - "view": the view is on screen and nothing of the page's own has the
 *     keyboard (body, or the slot) — the web view takes it;
 *   - "none": a press is under way (a click on the bar's buttons or field
 *     focuses those), the page is focusing its field itself, or something of
 *     the page's has it. */
export function frameFocusTarget(s: {
  pressing: boolean;
  addressing: boolean;
  wantsField: boolean;
  fieldActive: boolean;
  restActive: boolean;
  viewShown: boolean;
}): "field" | "view" | "none" {
  if (s.pressing || s.addressing) return "none";
  if (s.wantsField) return s.fieldActive ? "none" : "field";
  return s.viewShown && s.restActive ? "view" : "none";
}

// ---- what the field says when a page failed --------------------------------

/** A failed load's reason in plain words (Chromium's net error codes). */
export function failReason(code: number, text: string): string {
  switch (code) {
    case -105:
    case -137:
      return "The address could not be found";
    case -102:
      return "The site refused the connection";
    case -106:
      return "No internet connection";
    case -118:
    case -7:
      return "The site took too long to respond";
    default:
      return text || "The page could not be loaded";
  }
}

// ---- geometry for the occlusion scan ---------------------------------------

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A hole: a rect and its corner radius. */
export interface Hole extends Rect {
  r: number;
}

/** The most holes one view carries; past it the whole slot is one hole —
 *  host UI is never left covered. */
export const MAX_HOLES = 32;

export function intersect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const r = Math.min(a.x + a.width, b.x + b.width);
  const btm = Math.min(a.y + a.height, b.y + b.height);
  return r > x && btm > y ? { x, y, width: r - x, height: btm - y } : null;
}

export function translate<R extends Rect>(r: R, dx: number, dy: number): R {
  return { ...r, x: r.x + dx, y: r.y + dy };
}

/** A page's slot (in its own viewport px) in HOST px, cut to every box it may
 *  show in (its frame's client box, the frames' container): no page — and no
 *  frame briefly larger than its container mid-resize — can lay the web view
 *  over the strip, the rail or anything else of the window. Null: nothing
 *  left (the view is hidden this frame). */
export function slotInHost(slot: Rect, origin: { x: number; y: number }, bounds: readonly Rect[]): Rect | null {
  let r: Rect | null = translate(slot, origin.x, origin.y);
  for (const b of bounds) {
    r = intersect(r, b);
    if (!r) return null;
  }
  return r;
}

/** Does `outer` contain `inner` entirely? */
export function contains(outer: Rect, inner: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

/** Rounded to the half pixel (what a 2x screen can show), so a sub-pixel
 *  drift does not read as a change. */
export function half(n: number): number {
  return Math.round(n * 2) / 2;
}

/** Holes made fit to send: those that reach into the slot, each WHOLE — a
 *  menu hanging into the slot from the bar above keeps its box and its corner
 *  radius, so native rounds the corners that are inside the slot and cuts
 *  straight where the box leaves it (clipped here, the radius would have to
 *  go, and the page's backdrop showed in the menu's bottom corners) — rounded,
 *  those inside another dropped, and past MAX_HOLES the whole slot as one. */
export function finishHoles(holes: readonly Hole[], slot: Rect): Hole[] {
  const clipped: Hole[] = [];
  for (const h of holes) {
    if (!intersect(h, slot)) continue;
    const out = { x: half(h.x), y: half(h.y), width: half(h.width), height: half(h.height), r: half(Math.max(0, h.r)) };
    if (out.width <= 0 || out.height <= 0) continue;
    clipped.push(out);
  }
  const kept = clipped.filter(
    // Inside a ROUNDED hole's bounds is not inside its shape (its corners):
    // only a square-cornered hole swallows what its box holds — or a twin.
    (h, i) => !clipped.some((o, j) => j !== i && contains(o, h) && (contains(h, o) ? j < i && o.r <= h.r : o.r === 0)),
  );
  if (kept.length > MAX_HOLES) return [{ x: half(slot.x), y: half(slot.y), width: half(slot.width), height: half(slot.height), r: 0 }];
  return kept;
}

/** A rect as the protocol's `[x, y, w, h]`, rounded. */
export function rectTuple(r: Rect): [number, number, number, number] {
  // Rounded INWARD (the near edge up, the far edge down): the view never
  // reaches past the box it was cut to by a fraction of a pixel.
  const x = Math.ceil(r.x * 2) / 2;
  const y = Math.ceil(r.y * 2) / 2;
  const right = Math.floor((r.x + r.width) * 2) / 2;
  const bottom = Math.floor((r.y + r.height) * 2) / 2;
  return [x, y, Math.max(0, right - x), Math.max(0, bottom - y)];
}

/** A hole as the protocol's `[x, y, w, h, r]`. */
export function holeTuple(h: Hole): [number, number, number, number, number] {
  return [h.x, h.y, h.width, h.height, h.r];
}

/** ⌘= / ⌘+ → "zoom_in", ⌘− / ⌘_ → "zoom_out" (the web page's zoom), or null.
 *  ⌘ alone, Shift allowed (`+` and `_` are shifted keys on most layouts);
 *  the character or the physical key, so a layout that moves `=` keeps it. */
export function zoomStepOf(e: {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
}): "zoom_in" | "zoom_out" | null {
  if (e.isComposing || !e.metaKey || e.ctrlKey || e.altKey) return null;
  if (e.key === "=" || e.key === "+" || e.code === "Equal" || e.code === "NumpadAdd") return "zoom_in";
  if (e.key === "-" || e.key === "_" || e.code === "Minus" || e.code === "NumpadSubtract") return "zoom_out";
  return null;
}

/** ⌘⇧M (Ctrl+Shift+M off a Mac, `mod` the platform's primary key held): the
 *  browser tab's profile menu (D1741, as Chrome). By physical key too. */
export function isProfileMenuKey(
  e: { key: string; code: string; altKey: boolean; shiftKey: boolean; repeat?: boolean; isComposing?: boolean },
  mod: boolean,
): boolean {
  return !e.isComposing && !e.repeat && e.shiftKey && !e.altKey && mod && (e.code === "KeyM" || e.key.toLowerCase() === "m");
}

// ---- the stand-in: Screenshot and Comment on a web page (D1708) --------------

/** The stand-in's body while a round has no picture of the view (BrowserPage
 *  paints it in the app's colours): a plain page that says so. The words are a
 *  pseudo-element, so a click on them is a click on the page, as on a picture. */
export const STAND_IN_BLANK_CLASS = "fr-blank";

/** The stand-in frame's document (BrowserPage): empty and see-through under
 *  the view; its body wears the view's picture while a comment round is on
 *  (sized to the box, whatever the engine's pixel scale), or the blank. */
export const STAND_IN_SRCDOC =
  "<!doctype html><html><head><meta charset=\"utf-8\"><style>" +
  "html,body{margin:0;height:100%;overflow:hidden;background-color:transparent}" +
  "body{background-repeat:no-repeat;background-size:100% 100%}" +
  "body." +
  STAND_IN_BLANK_CLASS +
  "::after{content:\"Couldn\\2019t capture this page\";position:fixed;inset:0;display:flex;" +
  "align-items:center;justify-content:center;font:13px/1.4 -apple-system,system-ui,sans-serif;" +
  "opacity:.6;pointer-events:none}" +
  "</style></head><body></body></html>";

/** The comment layer's host and its shown bar (apps/claude/ann/types
 *  `ANN_LAYER_MARK`, AnnBar `paintBar`), spelled here so this leaf stays
 *  import-free of the chat. */
const ANN_LAYER_SELECTOR = "[data-fused-annotate]";
const ANN_BAR_SHOWN_SELECTOR = ".annbar.show";

interface QueryRoot {
  querySelector(selector: string): unknown;
}

/** The comment layer's shadow root in `doc`, or null. */
export function annLayerRootOf(doc: QueryRoot): QueryRoot | null {
  const host = doc.querySelector(ANN_LAYER_SELECTOR) as { shadowRoot?: QueryRoot | null } | null;
  return host?.shadowRoot ?? null;
}

/** Is a panel chat's comment round on over `doc` (the stand-in's)? Its bar
 *  shows — or its margin is still on the root: a send photographs the page
 *  as the notes were measured, after the bar has gone (`useAnnotations`
 *  `shotHold`). The chat's layer is in the document whenever it targets the
 *  page, so the layer alone says nothing. A walkthrough recording counts too
 *  (`.annbar.show.rec`): its clicks are marks on the layer's catch and its bar
 *  carries Done / Discard, so it needs the picture as much as a comment round. */
export function annRoundOn(doc: QueryRoot & { documentElement: { style: { marginTop: string } } | null }): boolean {
  try {
    if (doc.documentElement?.style.marginTop) return true;
    return !!annLayerRootOf(doc)?.querySelector(ANN_BAR_SHOWN_SELECTOR);
  } catch {
    return false;
  }
}

/** What a tab the chat's browser tools drive says of it: its strip
 *  outline's caption (D1745). */
export const DRIVEN_PHRASE = "A chat is using this tab";

/** What a tab Claude listens to says of it: its strip outline's caption
 *  (D1781 / SPEC BT-26), the twin of `DRIVEN_PHRASE`. */
export const LISTENING_PHRASE = "Claude is listening to this tab";

/** Listen is offered only while "Assisted calls and suggested actions" is on under Browser
 *  (D1815, SPEC BT-26): the ear, the pill, the strip's mark and the panel's
 *  row all follow this. */
export function listenOffered(p: { browser?: { enabled: boolean }; browser_assist?: { enabled: boolean } } | null | undefined): boolean {
  return p?.browser?.enabled === true && p.browser_assist?.enabled === true;
}

/** One view's Listen switch while it is not off (D1781). */
export interface ListenMark {
  state: "starting" | "listening" | "error";
  detail: string | null;
  site: string | null;
}

/** What a tab whose page shares the screen says of it: its strip outline's
 *  caption (D1785). */
export const SHARING_PHRASE = "Sharing your screen";

/** What a view's page captures now (native's `capture`, D1788): the tab's
 *  and the bar's in-use marks. */
export interface CaptureMark {
  camera: boolean;
  microphone: boolean;
}

/** A web address's origin (scheme, host, port), or "" (D1788). */
export function originOf(url: string | null | undefined): string {
  if (!url) return "";
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.origin : "";
  } catch {
    return "";
  }
}

/** A web address's host as native names a site in its events (no `www.`
 *  cut, unlike `hostOf`), or "" (D1788). */
export function rawHostOf(url: string | null | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** The in-use marks' captions (D1788). */
export const CAMERA_PHRASE = "Using your camera";
export const MICROPHONE_PHRASE = "Using your microphone";

/** One caption for what a tab captures, or "" for nothing. */
export function capturePhrase(mark: CaptureMark | null | undefined): string {
  if (!mark) return "";
  if (mark.camera && mark.microphone) return "Using your camera and microphone";
  return mark.camera ? CAMERA_PHRASE : mark.microphone ? MICROPHONE_PHRASE : "";
}

/** The words of a site permission state in the bar's popover (D1788). */
export const SITE_PERMISSION_WORDS = { allow: "Allowed", ask: "Ask", block: "Blocked" } as const;
export const SITE_PERMISSION_NAMES = { camera: "Camera", microphone: "Microphone", geolocation: "Location", clipboard: "Clipboard" } as const;

/** The quiet line after a request was answered from a remembered Allow
 *  (D1788): "Camera and microphone allowed for meet.google.com". */
export function permHintText(site: string, kinds: readonly ("camera" | "microphone" | "geolocation" | "clipboard")[]): string {
  const names = kinds.map((k) => SITE_PERMISSION_NAMES[k].toLowerCase());
  if (!names.length || !site) return "";
  const what = names.length === 1 ? names[0] : names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
  return `${what.charAt(0).toUpperCase()}${what.slice(1)} allowed for ${site}`;
}

/** One view the chat's browser tools drove: a call is running (or its short
 *  tail, `on`) and by which chat (D1745). */
export interface DriveMark {
  on: boolean;
  chat: string | null;
}

/** Does a driven view wear the mark (strip dot, page bar)? While a call is on,
 *  and after it for as long as the chat that drove it is still in its turn. */
export function driveShown(mark: DriveMark | undefined, running: ReadonlySet<string>): boolean {
  return !!mark && (mark.on || (mark.chat !== null && running.has(mark.chat)));
}

/** The chats in their turn now, from the tasks pulse rows (a chat's task key
 *  is its session id): running, or waiting on the person's answer to a card. */
export function runningChats(rows: readonly { key: string; status: string }[]): Set<string> {
  return new Set(rows.filter((r) => r.status === "in_progress" || r.status === "needs_attention").map((r) => r.key));
}
