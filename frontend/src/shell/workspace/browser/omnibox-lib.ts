// THE ADDRESS FIELD'S SUGGESTIONS, THE PURE HALF (SPEC §58 BT-14, D1740): what
// the browser tab's field lists under itself while the reader types, in what
// order, what fills in after the caret, and what Enter does. No DOM and no
// fetch (omnibox-data loads, Omnibox draws), so bun can test every rule.
//
// THE SAFETY RULE (`rankLocal`, row 1 is what Enter does): an inline fill, else
// a path the server confirmed, else a visited page the text spells exactly
// (on its stored scheme), else the typed address itself, else a learned
// shortcut typed EXACTLY, else a web search. Plain words with no fill still
// search, as before the list existed; a file never becomes row 1 because its
// name merely contains the words.
import { matchTokens, tildePath } from "../../../launcher/launcher-lib";
import { displayUrl, hostOf, isWebUrl, normalizeAddress, WEB_SEARCH_PREFIX } from "./browser-lib";

/** What a row is, and so what picking it does. */
export type OmniKind = "url" | "tab" | "app" | "canvas" | "file" | "folder" | "appfile" | "go" | "search";

/** What a picked row is learned as (the server's shortcut kinds). */
export type ShortcutKind = "url" | "app" | "appfile" | "canvas" | "file" | "folder";

/** A row's glyph: a site's (the + menu's Browser globe), the search's, or a
 *  page's as the strip draws it (TabIcon / RowIcon). */
export type OmniIcon =
  | { glyph: "web" | "search" }
  | { page: string; src: string | null; canvas?: string | null; home?: boolean };

export interface OmniRow {
  /** Unique within a list. */
  key: string;
  kind: OmniKind;
  /** A web url (url, go, search; a browser tab's page), else a same-origin
   *  path (an app, a file, another tab's page). */
  href: string;
  /** Where it leads (`destOf`): two rows to one place are one row. */
  dest: string;
  name: string;
  /** The dim part after the name ("" for none). */
  sub: string;
  /** What the field shows while the arrows are on this row. */
  fill: string;
  icon: OmniIcon;
  /** A history row Shift+Delete can forget. */
  canForget: boolean;
  /** The tab a "Switch to tab" row shows. */
  tabId?: string;
  /** An app's, canvas's or file's folder path (what a shortcut keeps). */
  path?: string;
  /** What picking it teaches the server, or null (the go and search rows). */
  learn: ShortcutKind | null;
  /** The server's answer for a typed path that exists (rule b). */
  pasted?: boolean;
  /** A second place it stands for (an app's own app page): a tab there is
   *  this row too. */
  alias?: string;
  /** A second name it is found by (an app's folder). */
  alt?: string;
  /** The names of the row an open tab the text does not name took: the tab
   *  is found by them too (D1740). */
  also?: string[];
  /** Picked before for letters that start this text (a learned shortcut):
   *  above every other match below row 1. */
  learned?: boolean;
  /** Higher leads (local rows only). */
  score: number;
}

/** A page the reader went to (GET /api/browser/history `visits`). */
export interface OmniVisit {
  url: string;
  title: string;
  count: number;
  typed: number;
  /** Unix seconds. */
  last: number;
}

/** A row the reader picked for a typed text (`shortcuts`). */
export interface OmniShortcut {
  text: string;
  kind: ShortcutKind;
  href: string;
  name: string;
  sub?: string;
  path?: string;
  n: number;
  last: number;
}

/** Another tab of the window (workspace-bridge `WsOpenTab`). */
export interface OmniTab {
  id: string;
  label: string;
  url: string;
  kind: string;
  icon: string | null;
  canvas?: string | null;
  home: boolean;
}

/** A desk app or canvas, already shaped as ⌘K draws it (omnibox-data). */
export interface OmniPlace {
  kind: "app" | "appfile" | "canvas";
  href: string;
  /** ⌘K's display name (an app's entry page title). */
  name: string;
  /** A second name it is found by (its folder's), when not the same. */
  alt?: string;
  sub: string;
  path: string;
  icon: OmniIcon;
  /** Last used, unix seconds, or null. */
  at: number | null;
  /** `OmniRow.alias`. */
  alias?: string;
}

export interface OmniSources {
  visits: readonly OmniVisit[];
  shortcuts: readonly OmniShortcut[];
  tabs: readonly OmniTab[];
  places: readonly OmniPlace[];
  /** The home folder, for an open tab's path with `~`. */
  home?: string | null;
}

/** The most rows the list shows. */
export const OMNI_MAX = 8;
/** Visits the empty field of a blank tab lists before its recents. */
export const ZERO_VISITS = 5;
/** The longest typed text a shortcut is learned for (the server's cap). */
export const SHORTCUT_TEXT_MAX = 64;
/** Picks before a learned shortcut may be row 1 or fill in: one pick only
 *  lifts it above plain history, below row 1. */
export const SHORTCUT_LEADS_AT = 2;

// ---- the url's forms -------------------------------------------------------

/** A url as it is matched and filled: no scheme, no leading `www.`, no
 *  trailing lone `/`, never a `user:password@` (displayUrl's rules). */
export function stripUrl(url: string): string {
  return partsOf(url).stripped;
}

/** A url's forms, each parsed once: a key runs the ranking over up to 2000
 *  visits, and a parse per visit per key is what would make typing lag. */
interface UrlParts {
  /** displayUrl: the scheme kept, credentials and a lone `/` gone. */
  full: string;
  stripped: string;
  /** Lower case, `www.` gone. */
  host: string;
  canon: string;
  lowFull: string;
  lowStripped: string;
}
const PARTS_MAX = 6000;
const parts = new Map<string, UrlParts>();

function partsOf(url: string): UrlParts {
  let p = parts.get(url);
  if (p) return p;
  if (parts.size >= PARTS_MAX) parts.clear();
  const full = displayUrl(url);
  const stripped = full.replace(/^https?:\/\//i, "").replace(/^www\./i, "");
  let canon = url;
  try {
    // Never a `user:password@` in a key: one page, one entry.
    const u = new URL(url);
    u.username = "";
    u.password = "";
    canon = u.href;
  } catch {
    /* kept as it is */
  }
  p = { full, stripped, host: (hostOf(url) ?? "").toLowerCase(), canon, lowFull: full.toLowerCase(), lowStripped: stripped.toLowerCase() };
  parts.set(url, p);
  return p;
}

/** The canonical form two rows to one web page share (credentials gone). */
function canonWeb(url: string): string {
  return partsOf(url).canon;
}

/** A web url as it is kept, sent and compared: canonical, credentials gone
 *  (`https://x.com` and `https://x.com/` are one page); null for any other. */
export function canonUrl(url: string): string | null {
  return isWebUrl(url) ? canonWeb(url) : null;
}

/** Where a row leads: one key per web page; per shell page its decoded path
 *  (its view params and any trailing `/` aside), so an app's row and the tab
 *  on it meet. */
export function destOf(kind: OmniKind, href: string): string {
  if (kind === "search") return "s:" + href;
  // (Read before the web test, which narrows `href` away on its false side.)
  const cut = href.search(/[?#]/);
  let path = cut === -1 ? href : href.slice(0, cut);
  if (kind === "url" || kind === "go" || isWebUrl(href)) return "w:" + canonWeb(href);
  try {
    path = decodeURIComponent(path);
  } catch {
    /* kept as it is */
  }
  return "p:" + path.replace(/(.)\/+$/, "$1");
}

// ---- frecency ----------------------------------------------------------------

const DAY = 86400;

/** How recent a time is, as Chrome weighs it: within 4 days 100, 14 days 70,
 *  31 days 50, 90 days 30, older 10. */
export function recencyBucket(last: number, now: number): number {
  const age = Math.max(0, now - last);
  if (age <= 4 * DAY) return 100;
  if (age <= 14 * DAY) return 70;
  if (age <= 31 * DAY) return 50;
  if (age <= 90 * DAY) return 30;
  return 10;
}

/** The most a visit's frecency counts (a tier step is 10000: frecency orders
 *  rows within a tier, never across one). */
export const FRECENCY_CAP = 3000;

/** A visit's weight: its recency × (visits + 2 × typed), capped. */
export function frecency(v: Pick<OmniVisit, "count" | "typed" | "last">, now: number): number {
  const uses = Math.max(0, v.count || 0) + 2 * Math.max(0, Number(v.typed) || 0);
  return Math.min(FRECENCY_CAP, recencyBucket(v.last, now) * uses);
}

// ---- match tiers ---------------------------------------------------------------

const TIER = 10000;

/** Does `t` start a word in `text` (its start, or after a non-letter/digit)? */
function wordStart(text: string, t: string): boolean {
  for (let at = text.indexOf(t); at !== -1; at = text.indexOf(t, at + 1)) {
    if (at === 0 || !/[\p{L}\p{N}]/u.test(text[at - 1])) return true;
  }
  return false;
}

/** One word against a web page: 4 the host's (or stripped url's) start, 3 a
 *  host label's start (after a `.`), 2 a word start in its path or title, 1
 *  anywhere in its url or title, 0 nowhere. `t` lower case. */
export function urlTier(t: string, url: string, title: string): number {
  const { lowStripped: stripped, host, lowFull: full } = partsOf(url);
  if (host.startsWith(t) || stripped.startsWith(t) || full.startsWith(t)) return 4;
  if (host.includes("." + t)) return 3;
  const cut = stripped.search(/[/?#]/);
  const path = cut === -1 ? "" : stripped.slice(cut);
  const low = (title || "").toLowerCase();
  if (wordStart(path, t) || wordStart(low, t)) return 2;
  if (full.includes(t) || low.includes(t)) return 1;
  return 0;
}

/** One word against a name: 4 its start, 3 a word's start, 1 anywhere. */
export function nameTier(t: string, name: string): number {
  const low = (name || "").toLowerCase();
  if (low.startsWith(t)) return 4;
  if (wordStart(low, t)) return 3;
  return low.includes(t) ? 1 : 0;
}

/** Every word must match somewhere; the first word's tier is the row's. */
function allTier(tokens: readonly string[], tierOf: (t: string) => number): number {
  if (!tokens.length) return 0;
  const first = tierOf(tokens[0]);
  if (!first) return 0;
  for (let i = 1; i < tokens.length; i++) if (!tierOf(tokens[i])) return 0;
  return first;
}

// ---- inline fill -------------------------------------------------------------

/** What fills in after the caret, and the row it stands for. */
export interface InlineFill {
  /** The field's whole text: what was typed, then the filled rest. */
  text: string;
  row: OmniRow;
}

/** The forms a visit is typed as, each with where its host ends. */
function urlForms(url: string): { form: string; hostEnd: number; hostStart: number }[] {
  const { stripped, full } = partsOf(url);
  const out: { form: string; hostEnd: number; hostStart: number }[] = [];
  const add = (form: string, hostStart: number) => {
    const rest = form.slice(hostStart).search(/[/?#]/);
    out.push({ form, hostStart, hostEnd: rest === -1 ? form.length : hostStart + rest });
  };
  add(stripped, 0);
  if (/^(https?:\/\/)?www\./i.test(full)) add("www." + stripped, 0);
  const scheme = full.indexOf("://");
  if (scheme !== -1) add(full, scheme + 3);
  return out;
}

function originRoot(url: string): string {
  try {
    const u = new URL(url);
    return u.origin + "/";
  } catch {
    return url;
  }
}

/** Does `typed` start the url form `f`: the host in any case, the path and
 *  query only as typed (D1740)? Every fill and the exact visit go by it. */
function startsForm(typed: string, f: { form: string; hostEnd: number }): boolean {
  return f.form.toLowerCase().startsWith(typed.toLowerCase()) && f.form.slice(f.hostEnd, typed.length) === typed.slice(f.hostEnd);
}

/** A typed text's one fill candidate from a visit: to the HOST, Chrome style
 *  (the typed path completed to the stored url once the text has a `/` past
 *  the host), or null when the visit does not start with the text. */
function visitFill(typed: string, v: OmniVisit): { text: string; href: string; hostEnd: number } | null {
  for (const f of urlForms(v.url)) {
    if (!startsForm(typed, f)) continue;
    const pathTyped = typed.length > f.hostStart && typed.indexOf("/", f.hostStart) !== -1;
    // A typed `?` or `#` is past the host too: the stored url completes it.
    const pastHost = pathTyped || typed.length > f.hostEnd;
    if (pastHost) return { text: typed + f.form.slice(typed.length), href: v.url, hostEnd: f.hostEnd };
    return { text: typed + f.form.slice(typed.length, f.hostEnd), href: originRoot(v.url), hostEnd: f.hostEnd };
  }
  return null;
}

/** A learned shortcut's fill: its page's whole stripped url, or an app's or
 *  canvas's name, when it starts with the text. Files never fill. */
function shortcutFill(typed: string, s: OmniShortcut, row: OmniRow): string | null {
  const t = typed.toLowerCase();
  if (!s.text.toLowerCase().startsWith(t)) return null;
  // What it fills is the LIVE row's (`resolveShortcut`): a page's address,
  // an app's or canvas's name as it reads now.
  if (row.kind === "url" || (row.kind === "tab" && isWebUrl(row.href))) {
    for (const f of urlForms(row.href)) if (startsForm(typed, f)) return typed + f.form.slice(typed.length);
    return null;
  }
  if (row.kind === "app" || row.kind === "canvas") return row.name.toLowerCase().startsWith(t) ? typed + row.name.slice(typed.length) : null;
  return null;
}

/**
 * A LEARNED SHORTCUT IS A RANK, NOT A ROW: the live row to its place — a
 * desk or ⌘K app or canvas, a visited page, an open tab (`identities`) —
 * carrying `score`, as it reads now (its kind, name, folder, icon, forget).
 * Only when nothing live is there (a file no source lists now) the row is
 * drawn from what was stored.
 */
export function resolveShortcut(s: OmniShortcut, src: Pick<OmniSources, "visits" | "places"> & Partial<Pick<OmniSources, "tabs">>, score: number): OmniRow {
  const snap = shortcutRow(s, score);
  const ids = new Set(identities(snap));
  const meets = (r: OmniRow) => identities(r).some((k) => ids.has(k));
  for (const p of src.places) {
    const r = placeRow(p, score);
    if (meets(r)) return r;
  }
  if (snap.dest.startsWith("w:")) {
    for (const v of src.visits) if (isWebUrl(v.url) && destOf("url", v.url) === snap.dest) return urlRow(v.url, v.title, score, true);
  }
  for (const t of src.tabs ?? []) {
    const r = tabRow(t, score, src);
    if (meets(r)) return r;
  }
  return snap;
}

/** What picking `row` teaches the server, or null: a row as it is; an open
 *  tab as the item it shows — its web page, or the app, canvas or file a
 *  place lists there — and nothing for a tab on anything else. */
export function learnTarget(
  row: OmniRow,
  src: Pick<OmniSources, "places">,
): { kind: ShortcutKind; href: string; name: string; sub: string; path: string } | null {
  if (row.kind !== "tab") return row.learn ? { kind: row.learn, href: row.href, name: row.name, sub: row.sub, path: row.path ?? "" } : null;
  if (isWebUrl(row.href)) return { kind: "url", href: row.href, name: row.name, sub: "", path: "" };
  const ids = new Set(identities(row));
  for (const p of src.places) {
    const r = placeRow(p, 0);
    if (identities(r).some((k) => ids.has(k))) return { kind: p.kind, href: p.href, name: p.name, sub: p.sub, path: p.path };
  }
  return null;
}

// ---- rows ---------------------------------------------------------------------

function urlRow(url: string, title: string, score: number, canForget: boolean): OmniRow {
  const stripped = stripUrl(url);
  const name = (title || "").trim() || stripped;
  return {
    key: "url:" + canonWeb(url),
    kind: "url",
    href: url,
    dest: destOf("url", url),
    name,
    sub: name === stripped ? "" : stripped,
    fill: partsOf(url).full,
    icon: { glyph: "web" },
    canForget,
    learn: "url",
    score,
  };
}

function placeRow(p: OmniPlace, score: number): OmniRow {
  return {
    key: p.kind + ":" + p.href,
    kind: p.kind,
    href: p.href,
    dest: destOf(p.kind, p.href),
    name: p.name,
    sub: p.sub,
    fill: p.name,
    icon: p.icon,
    canForget: false,
    path: p.path,
    ...(p.alias ? { alias: p.alias } : {}),
    ...(p.alt ? { alt: p.alt } : {}),
    learn: p.kind,
    score,
  };
}

/** A browser tab's web page, or null for another tab. */
function tabWebUrl(t: OmniTab): string | null {
  if (t.kind !== "web") return null;
  try {
    const u = new URL(t.url, "http://x.invalid");
    if (u.pathname !== "/browser") return null;
    // An untouched start page is a new tab, not a page to switch to.
    if (u.searchParams.get("start")) return null;
    const web = u.searchParams.get("url");
    return isWebUrl(web) ? canonWeb(web) : null;
  } catch {
    return null;
  }
}

/** An open tab's page as a path to read: an explorer view's file or folder
 *  with `~`, any other page's own path. */
function tabPagePath(url: string, home: string | null | undefined): string {
  const cut = url.search(/[?#]/);
  let path = cut === -1 ? url : url.slice(0, cut);
  try {
    path = decodeURIComponent(path);
  } catch {
    /* kept as it is */
  }
  const VIEW = "/explorer/view";
  return path.startsWith(VIEW + "/") ? tildePath(path.slice(VIEW.length), home) : path;
}

/** A tab row's dim part: the item it shows as that item's own row says it
 *  (an app's folder; a page's address), else its page's path — two tabs on
 *  two folders called Downloads never read the same. */
function tabRow(t: OmniTab, score: number, src?: Pick<OmniSources, "places" | "home">): OmniRow {
  const web = tabWebUrl(t);
  const href = web ?? t.url;
  const dest = web ? destOf("url", web) : destOf("tab", t.url);
  let sub = web ? stripUrl(web) : "";
  if (!web) {
    const place = src?.places.find((p) => destOf(p.kind, p.href) === dest || p.alias === dest);
    sub = place ? place.sub : tabPagePath(t.url, src?.home);
  }
  return {
    key: "tab:" + t.id,
    kind: "tab",
    href,
    dest,
    name: t.label || (web ? stripUrl(web) : t.url),
    sub,
    fill: web ? partsOf(web).full : t.label,
    icon: { page: t.kind, src: t.icon, canvas: t.canvas ?? null, home: t.home },
    canForget: false,
    tabId: t.id,
    // What it teaches is the item it shows (`learnTarget`), never the tab.
    learn: web ? "url" : null,
    score,
  };
}

function shortcutRow(s: OmniShortcut, score: number): OmniRow {
  if (s.kind === "url") return { ...urlRow(s.href, s.name, score, false), key: "sc:" + canonWeb(s.href) };
  const kind: OmniKind = s.kind;
  return {
    key: "sc:" + s.kind + ":" + s.href,
    kind,
    href: s.href,
    dest: destOf(kind, s.href),
    name: s.name,
    sub: s.sub ?? "",
    fill: s.name,
    icon: { page: s.kind === "appfile" ? "app" : s.kind, src: null },
    canForget: false,
    ...(s.path ? { path: s.path } : {}),
    learn: s.kind,
    score,
  };
}

/** The verbatim row: the typed text is an address and Enter goes there. */
export function goRow(typed: string, url: string): OmniRow {
  return {
    key: "go:" + url,
    kind: "go",
    href: url,
    dest: destOf("go", url),
    name: typed.trim(),
    // The address it will load, when that says more than the typed text.
    sub: stripUrl(url) === bareRoot(typed.trim().replace(/^https?:\/\//i, "").replace(/^www\./i, "")) ? "" : displayUrl(url),
    fill: typed,
    icon: { glyph: "web" },
    canForget: false,
    learn: null,
    score: 0,
  };
}

/** "Search Google for …": always there for typed text, last unless it is row 1. */
export function searchRow(typed: string): OmniRow {
  const q = typed.trim();
  const href = WEB_SEARCH_PREFIX + encodeURIComponent(q);
  return {
    key: "search",
    kind: "search",
    href,
    dest: destOf("search", href),
    name: q,
    sub: "",
    fill: typed,
    icon: { glyph: "search" },
    canForget: false,
    learn: null,
    score: 0,
  };
}

/** Is the text a path the server may confirm (rule b): absolute, `~`, a
 *  drive, or a `file://` url. */
export function looksLikePath(typed: string): boolean {
  const s = typed.trim().replace(/^(['"])(.*)\1$/, "$2");
  return /^(\/|~|file:\/\/|[A-Za-z]:[\\/]|\\\\)/.test(s);
}

/** Does `row` still answer `typed` (an async row kept while the next answer
 *  is on its way): every word in its name or dim part. */
export function rowMatches(row: Pick<OmniRow, "name" | "sub" | "alt" | "also" | "href" | "kind">, typed: string): boolean {
  const tokens = matchTokens(typed);
  if (!tokens.length) return false;
  const web = (row.kind === "url" || row.kind === "tab") && isWebUrl(row.href) ? " " + stripUrl(row.href) : "";
  const has = (s: string) => tokens.every((t) => s.toLowerCase().includes(t));
  // Its own names together; the row a tab took, as that row alone (D1740).
  return has(row.name + " " + (row.alt ?? "") + " " + row.sub + web) || (!!row.also && has(row.also.join(" ") + web));
}

/**
 * THE LIST ON THE NEXT KEY, WHILE ITS ANSWER IS PENDING (Chrome's
 * CopyOldMatches): row 1 is the fresh ranking's (it follows the text at once);
 * then the fresh local rows; then the rows on screen that still match, then
 * those that no longer do — all held, in their order, so the list never
 * shrinks between keys; the search row last. Never more rows than were shown
 * unless fresh local rows add some; at most `max`. The held rows that do not
 * match leave when the answer lands, fails, or is late (`dropStale`).
 */
export function carryOver(shown: readonly OmniRow[], fresh: readonly OmniRow[], typed: string, max = OMNI_MAX): OmniRow[] {
  if (!fresh.length) return [];
  const first = fresh[0];
  const tail = fresh.length > 1 && fresh[fresh.length - 1].kind === "search" ? fresh[fresh.length - 1] : null;
  const seen = new Set(identities(first));
  if (tail) identities(tail).forEach((k) => seen.add(k));
  // Each row once by its key, a tab too (D1740).
  const keys = new Set([first.key]);
  const take = (r: OmniRow): boolean => {
    const ids = identities(r);
    if (keys.has(r.key) || (r.kind !== "tab" && ids.some((k) => seen.has(k)))) return false;
    keys.add(r.key);
    ids.forEach((k) => seen.add(k));
    return true;
  };
  const local = fresh.slice(1, tail ? -1 : undefined).filter(take);
  const matching: OmniRow[] = [];
  const stale: OmniRow[] = [];
  for (const r of shown) {
    if (r.kind === "go" || r.kind === "search" || r.pasted) continue;
    const matches = rowMatches(r, typed);
    if (!take(r)) continue;
    // A held learned row was learned for an earlier text (one learned for
    // this text came in `local`): it is no longer learned (D1740).
    const held = r.learned ? { ...r, learned: false } : r;
    if (matches) matching.push(held);
    else stale.push(held);
  }
  const extra = tail ? 1 : 0;
  const total = Math.min(max, Math.max(shown.length, 1 + local.length + matching.length + extra));
  const middle = [...local, ...matching, ...stale].slice(0, Math.max(0, total - 1 - extra));
  return [first, ...middle, ...(tail ? [tail] : [])];
}

/** The held rows that no longer match `typed` leave (its answer landed,
 *  failed, or is late): row 1, the typed address, the search row, the rows
 *  that match, a row picked before for this text (`learned`, though its name
 *  may not hold the text: D1740), and the one the reader's arrows are on
 *  (`keepKey`) stay. */
export function dropStale(rows: readonly OmniRow[], typed: string, keepKey: string | null): OmniRow[] {
  return rows.filter((r, i) => i === 0 || r.kind === "search" || r.kind === "go" || r.learned || r.key === keepKey || rowMatches(r, typed));
}

export interface Ranked {
  rows: OmniRow[];
  /** The field's text with the inline fill, or null for none. */
  fill: string | null;
}

/**
 * THE LIST FOR `typed`, from what is in memory (synchronous: every key).
 * `inline` is false after a deletion, a paste, mid-composition or with the
 * caret not at the end: nothing fills in then. Row 1 is what Enter does (the
 * header's rule); the search row, when not row 1, is the last; at most `max`.
 */
export function rankLocal(
  typed: string,
  src: OmniSources,
  now: number,
  // `accepted`: the text is a fill the reader just took (Tab, →): its row
  // stays row 1 though the text may now hold a space ("Standup Recap").
  opts: { inline: boolean; accepted?: boolean; max?: number },
): Ranked {
  const max = opts.max ?? OMNI_MAX;
  const text = typed.trim();
  if (!text) return { rows: [], fill: null };
  const tokens = text.toLowerCase().split(/\s+/).filter(Boolean);
  const lowTyped = text.toLowerCase();

  // ---- the candidates, each with its score ----
  const cands: OmniRow[] = [];
  for (const v of src.visits) {
    if (!isWebUrl(v.url)) continue;
    const tier = allTier(tokens, (t) => urlTier(t, v.url, v.title));
    if (tier) cands.push(urlRow(v.url, v.title, tier * TIER + frecency(v, now), true));
  }
  for (const p of src.places) {
    const tier = allTier(tokens, (t) => Math.max(nameTier(t, p.name), p.alt ? nameTier(t, p.alt) : 0));
    if (tier) cands.push(placeRow(p, tier * TIER + (p.at ? recencyBucket(p.at, now) * 5 : 0)));
  }
  // A shortcut learned for a text that starts with this one: above every tier
  // (the reader picked it for these very letters) — picked once, just above
  // the best history match; picked again, above everything.
  for (const s of src.shortcuts) {
    if (!s.text.toLowerCase().startsWith(lowTyped)) continue;
    const base = (s.n || 0) >= SHORTCUT_LEADS_AT ? 5 * TIER : 4 * TIER + FRECENCY_CAP + 1000;
    cands.push({ ...resolveShortcut(s, src, base + Math.min(20, s.n || 0) * recencyBucket(s.last, now)), learned: true });
  }
  // Open tabs: a browser tab by its page and its title, any other by its
  // label; a little above history of the same tier.
  // A tab the text does not name is kept too, at -1 (left out below unless a
  // row to its place takes it): it still replaces that row (D1740).
  const tabs: OmniRow[] = [];
  for (const t of src.tabs) {
    const web = tabWebUrl(t);
    const tier = allTier(tokens, (w) => Math.max(nameTier(w, t.label), web ? urlTier(w, web, t.label) : 0));
    tabs.push(tabRow(t, tier ? tier * TIER + 2000 : -1, src));
  }

  // ---- dedupe by destination: an open tab beats any other row to it, and
  // carries its score and its learned rank; else the best-scored row wins ----
  const byDest = new Map<string, OmniRow>();
  for (const r of tabs) {
    const had = byDest.get(r.dest);
    if (!had || had.score < r.score) byDest.set(r.dest, r);
  }
  const intoTab = (tab: OmniRow, r: OmniRow) => {
    if (tab.score < 0) tab.also = r.alt ? [r.name, r.alt] : [r.name];
    tab.score = Math.max(tab.score, r.score);
    if (r.learned) tab.learned = true;
  };
  for (const r of cands) {
    // An open tab on an app's own app page is that app too.
    const onTab = r.alias ? byDest.get(r.alias) : undefined;
    if (onTab?.kind === "tab") {
      intoTab(onTab, r);
      continue;
    }
    const had = byDest.get(r.dest);
    if (!had) byDest.set(r.dest, r);
    else if (had.kind === "tab") intoTab(had, r);
    // A history row keeps Shift+Delete when a shortcut to it scored higher.
    else if (had.score < r.score) byDest.set(r.dest, { ...r, canForget: r.canForget || had.canForget });
    else if (r.canForget && !had.canForget) byDest.set(r.dest, { ...had, canForget: true });
  }
  // By how well the text names it first (across kinds: an exact folder name
  // beats a word deep in an app's title), then visits, recency, the rest.
  const ranked = [...byDest.values()].filter((r) => r.score >= 0).sort((a, b) => quality(b, text) - quality(a, text) || b.score - a.score);

  // ---- row 1 ----
  const fill = opts.inline || opts.accepted ? inlineFill(typed, src, now, opts.accepted === true) : null;
  let first: OmniRow;
  const next = normalizeAddress(text);
  const isSearch = !next || next.startsWith(WEB_SEARCH_PREFIX);
  const exact = src.shortcuts
    .filter((s) => s.text.toLowerCase() === lowTyped && (s.n || 0) >= SHORTCUT_LEADS_AT)
    .sort((a, b) => (b.n || 0) - (a.n || 0) || b.last - a.last)[0];
  // (c') the typed text IS a page already visited (an accepted fill, or the
  // whole host typed): that page on its own scheme — an http-only host stays
  // http — never https by the address rule.
  const visited = fill ? null : typedVisit(typed, src.visits, now, next && !isSearch ? next : null);
  if (fill) {
    // (a) the inline fill: its own row, or the ranked one to the same place.
    const same = byDest.get(fill.row.dest);
    first = same && same.kind !== "tab" ? { ...same, fill: fill.text } : fill.row;
  } else if (visited) first = visited;
  else if (!isSearch && next) first = goRow(typed, next); // (c)
  else if (exact) first = resolveShortcut(exact, src, 0); // (d)
  else first = searchRow(typed); // (e)
  // Row 1 to a page an open tab shows IS that tab ("Switch to tab"), with
  // row 1's rank and its fill — never two rows to one page. Not the typed
  // address (the reader asked to go there) nor the search.
  if (first.kind !== "go" && first.kind !== "search") {
    const tab = byDest.get(first.dest) ?? (first.alias ? byDest.get(first.alias) : undefined);
    if (tab?.kind === "tab") first = { ...tab, fill: first.fill };
  }

  const rows: OmniRow[] = [first];
  const seen = new Set<string>(identities(first));
  for (const r of ranked) {
    if (rows.length >= max - (first.kind === "search" ? 0 : 1)) break;
    if (r.key === first.key) continue;
    // One row per place (its page, its path, its face) — but a tab to row
    // 1's page stays ("Switch to tab" is another act).
    const ids = identities(r);
    if (r.kind !== "tab" && ids.some((k) => seen.has(k))) continue;
    ids.forEach((k) => seen.add(k));
    rows.push(r);
  }
  if (first.kind !== "search") rows.push(searchRow(typed));
  return { rows: rows.slice(0, max), fill: fill ? fill.text : null };
}

/** A bare host's root slash dropped (`site.test/` is `site.test`); a path's
 *  trailing slash is the reader's and stays (D1740). */
function bareRoot(t: string): string {
  return t.replace(/^([^/?#]+)\/$/, "$1");
}

/** The reader's text as a stripped url is spelled, for an exact compare;
 *  null when it names its own scheme (then the scheme is the reader's) or
 *  holds whitespace. */
function strippedTyped(typed: string): string | null {
  const t = typed.trim().toLowerCase();
  if (!t || /\s/.test(t) || /^[a-z][a-z0-9+.-]*:\/\//.test(t)) return null;
  return bareRoot(t.replace(/^www\./, ""));
}

/**
 * ROW 1 WHEN THE TEXT IS A PAGE ALREADY VISITED (Chrome's rule): the text
 * equals a visit's stripped url → that history row, its stored url and
 * scheme; it equals a visited HOST (no page on the bare host kept) → the
 * typed address (`next`) on the scheme of the best visit there. Null for
 * neither: the usual rule goes on.
 */
export function typedVisit(typed: string, visits: readonly OmniVisit[], now: number, next: string | null): OmniRow | null {
  const t = strippedTyped(typed);
  if (!t) return null;
  const kept = bareRoot(typed.trim().replace(/^www\./i, ""));
  let exact: { v: OmniVisit; f: number } | null = null;
  let onHost: { v: OmniVisit; f: number } | null = null;
  for (const v of visits) {
    if (!isWebUrl(v.url)) continue;
    const p: UrlParts = partsOf(v.url);
    const f: number = frecency(v, now);
    if (p.lowStripped === t) {
      if (!startsForm(kept, urlForms(v.url)[0])) continue;
      if (!exact || f > exact.f) exact = { v, f };
      continue;
    }
    const cut: number = p.lowStripped.search(/[/?#]/);
    if ((cut === -1 ? p.lowStripped : p.lowStripped.slice(0, cut)) === t && (!onHost || f > onHost.f)) onHost = { v, f };
  }
  if (exact) return urlRow(exact.v.url, exact.v.title, 0, true);
  if (!onHost || !next) return null;
  try {
    const u = new URL(next);
    u.protocol = new URL(onHost.v.url).protocol;
    return goRow(typed, u.href);
  } catch {
    return null;
  }
}

/**
 * THE INLINE FILL for `typed` (no whitespace, at least one letter): a learned
 * shortcut whose text and fill both start with it wins; else the best visit
 * starting with it, filled to its host (summed per host, as Chrome does), or
 * an app or canvas whose name starts with it. Null for none. `exact` (a fill
 * the reader just took): only a candidate the text already spells whole —
 * spaces allowed —, so its row stays row 1 and nothing more fills in.
 */
export function inlineFill(
  typed: string,
  src: Pick<OmniSources, "visits" | "shortcuts" | "places">,
  now: number,
  exact = false,
): InlineFill | null {
  if (!typed || (!exact && /\s/.test(typed))) return null;
  const lowTyped = typed.toLowerCase();
  const fits = (text: string) => !exact || text.length === typed.length;
  let bestSc: { s: OmniShortcut; text: string; row: OmniRow } | null = null;
  for (const s of src.shortcuts) {
    // Picked once is not yet a habit: no fill from it.
    if ((s.n || 0) < SHORTCUT_LEADS_AT || !s.text.toLowerCase().startsWith(lowTyped)) continue;
    const row = resolveShortcut(s, src, 0);
    const text = shortcutFill(typed, s, row);
    if (!text || !fits(text)) continue;
    if (!bestSc || (s.n || 0) * recencyBucket(s.last, now) > (bestSc.s.n || 0) * recencyBucket(bestSc.s.last, now)) bestSc = { s, text, row };
  }
  if (bestSc) return { text: bestSc.text, row: { ...bestSc.row, fill: bestSc.text } };
  // Visits, summed per filled text: ten pages under one host make the host.
  const byText = new Map<string, { text: string; href: string; score: number; title: string; exact: boolean }>();
  for (const v of src.visits) {
    if (!isWebUrl(v.url)) continue;
    const f = visitFill(typed, v);
    if (!f || !fits(f.text)) continue;
    // One key per fill: the host in any case, the path and query as stored (D1740).
    const k = f.text.slice(0, f.hostEnd).toLowerCase() + f.text.slice(f.hostEnd);
    const had = byText.get(k);
    const isRoot = canonWeb(v.url) === canonWeb(f.href);
    const score = frecency(v, now);
    if (had) {
      had.score += score;
      if (isRoot) {
        had.title = v.title;
        had.exact = true;
      }
    } else byText.set(k, { text: f.text, href: f.href, score, title: isRoot ? v.title : "", exact: isRoot });
  }
  let best: { text: string; href: string; score: number; title: string; exact: boolean } | null = null;
  for (const c of byText.values()) if (!best || c.score > best.score) best = c;
  let bestPlace: { p: OmniPlace; score: number } | null = null;
  for (const p of src.places) {
    if (!p.name.toLowerCase().startsWith(lowTyped) || !fits(p.name)) continue;
    // A desk row weighs as two recent visits would.
    const score = (p.at ? recencyBucket(p.at, now) : 10) * 2;
    if (!bestPlace || score > bestPlace.score) bestPlace = { p, score };
  }
  if (bestPlace && (!best || bestPlace.score > best.score)) {
    const text = typed + bestPlace.p.name.slice(typed.length);
    return { text, row: { ...placeRow(bestPlace.p, 0), fill: text } };
  }
  if (!best) return null;
  const row = urlRow(best.href, best.title, 0, best.exact);
  return { text: best.text, row: { ...row, fill: best.text } };
}

/** THE EMPTY FIELD OF A BLANK TAB: the most used pages (up to ZERO_VISITS),
 *  then the desk's and the palette's recents (`recents`, async). No search
 *  row: there is nothing to search for. */
export function zeroRows(src: Pick<OmniSources, "visits" | "places">, now: number, recents: readonly OmniRow[], max = OMNI_MAX): OmniRow[] {
  const visits = src.visits
    .filter((v) => isWebUrl(v.url))
    .map((v) => ({ v, f: frecency(v, now) }))
    .sort((a, b) => b.f - a.f || b.v.last - a.v.last)
    .slice(0, ZERO_VISITS)
    .map(({ v, f }) => urlRow(v.url, v.title, f, true));
  // The places the reader has used (the desk's), most recent first.
  const places = src.places
    .filter((p) => p.at !== null)
    .sort((a, b) => (b.at ?? -1) - (a.at ?? -1))
    .map((p) => placeRow(p, 0));
  const out: OmniRow[] = [];
  const seen = new Set<string>();
  for (const r of [...visits, ...places, ...recents]) {
    if (out.length >= max) break;
    const ids = identities(r);
    if (ids.some((k) => seen.has(k))) continue;
    ids.forEach((k) => seen.add(k));
    out.push(r);
  }
  return out;
}

/** How well `typed` names a row, the same for every kind: 4 its whole name
 *  (case aside), 3 its start, 2 a word's start, 1 anywhere, 0 no name of it
 *  holds the first word; 5 a row picked before for these letters. A page is
 *  named by its title, its address and its host; an app by its folder too. */
export function quality(r: Pick<OmniRow, "kind" | "name" | "href" | "alt" | "also" | "learned">, typed: string): number {
  if (r.learned) return 5;
  const t = typed.trim().toLowerCase();
  if (!t) return 0;
  const first = t.split(/\s+/)[0];
  const names = [r.name];
  if (r.alt) names.push(r.alt);
  if (r.also) names.push(...r.also);
  if ((r.kind === "url" || r.kind === "tab") && isWebUrl(r.href)) names.push(stripUrl(r.href), partsOf(r.href).host);
  let best = 0;
  for (const raw of names) {
    const n = (raw || "").toLowerCase();
    if (!n) continue;
    const q = n === t ? 4 : n.startsWith(t) ? 3 : wordStart(n, first) ? 2 : n.includes(first) ? 1 : 0;
    if (q > best) best = q;
  }
  return best;
}

/**
 * ASYNC ROWS LANDING, BY RELEVANCE: merged as `mergeAsync` does (row 1 kept
 * but for a confirmed typed path), then — while the reader is not in the list
 * (no arrow pressed, no pointer over it) — rows 2..n re-sorted by `quality`
 * across kinds, the server's own order kept among its rows on a tie; the
 * search row last; at most `max`. With the reader in the list: append-only.
 */
export function mergeLanded(
  shown: readonly OmniRow[],
  incoming: readonly OmniRow[],
  typed: string,
  opts: { inlined: boolean; inList: boolean; max?: number; keepKey?: string | null },
): OmniRow[] {
  const max = opts.max ?? OMNI_MAX;
  if (opts.inList) return mergeAsync(shown, incoming, { inlined: opts.inlined, max, keepKey: opts.keepKey });
  const rows = mergeAsync(shown, incoming, { inlined: opts.inlined, max: Number.MAX_SAFE_INTEGER });
  if (rows.length < 2) return rows;
  const first = rows[0];
  const tail = rows.length > 1 && rows[rows.length - 1].kind === "search" ? rows[rows.length - 1] : null;
  const middle = rows.slice(1, tail ? -1 : undefined);
  // Within a tier the answer's own order (the server's `mixed`) leads, for
  // its rows already on screen too — a held row never keeps a stale place;
  // the rows it did not name follow, by score, then as they stood.
  const at = new Map<string, number>();
  incoming.forEach((r, i) => identities(r).forEach((k) => at.has(k) || at.set(k, i)));
  const rank = (r: OmniRow) => {
    for (const k of identities(r)) {
      const i = at.get(k);
      if (i !== undefined) return i;
    }
    return Number.MAX_SAFE_INTEGER;
  };
  middle.sort((a, b) => quality(b, typed) - quality(a, typed) || rank(a) - rank(b) || b.score - a.score);
  const room = max - 1 - (tail ? 1 : 0);
  return [first, ...middle.slice(0, room), ...(tail ? [tail] : [])];
}

/**
 * ASYNC ROWS INTO A LIST ON SCREEN, STABLY: every row shown keeps its place;
 * the new ones (deduped by destination) take the free slots before the
 * trailing search row. Row 1 changes for one thing only (rule b): a typed
 * path the server confirmed, when row 1 is not an inline fill — `inlined`
 * says it is. At most `max`.
 */
export function mergeAsync(shown: readonly OmniRow[], incoming: readonly OmniRow[], opts: { inlined: boolean; max?: number; keepKey?: string | null }): OmniRow[] {
  const max = opts.max ?? OMNI_MAX;
  let rows = [...shown];
  const pasted = incoming.find((r) => r.pasted);
  if (pasted && rows.length && !opts.inlined && !rows[0].pasted) {
    const old = rows[0];
    const its = new Set(identities(pasted));
    const rest = rows.slice(1).filter((r) => !identities(r).some((k) => its.has(k)));
    // The search row goes back to the end; anything else steps down one —
    // unless row 1 was this very file already (a learned pick of that path).
    if (identities(old).some((k) => its.has(k))) rows = [pasted, ...rest];
    else rows = old.kind === "search" ? [pasted, ...rest, old] : [pasted, old, ...rest];
  }
  const tail = rows.length > 1 && rows[rows.length - 1].kind === "search" ? rows.pop()! : null;
  const room = max - (tail ? 1 : 0);
  // The row the arrows are on stays; the last other row makes the room (D1740).
  const kept = opts.keepKey ? rows.findIndex((r) => r.key === opts.keepKey) : -1;
  rows = kept >= room ? [...rows.slice(0, room - 1), rows[kept]] : rows.slice(0, room);
  const seen = new Set<string>();
  const see = (r: OmniRow) => identities(r).forEach((k) => seen.add(k));
  rows.forEach(see);
  if (tail) see(tail);
  for (const r of incoming) {
    if (rows.length >= room) break;
    if (identities(r).some((k) => seen.has(k))) continue;
    see(r);
    rows.push(r);
  }
  if (tail) rows.push(tail);
  return rows;
}

/** Every way a row names its place: its destination, its alias, its file
 *  path, and for a file or folder its face (name and folder) — two rows that
 *  share one are one row. */
export function identities(r: Pick<OmniRow, "dest" | "alias" | "path" | "kind" | "name" | "sub">): string[] {
  const out = [r.dest];
  if (r.alias) out.push(r.alias);
  if (r.path && r.kind !== "url" && r.kind !== "tab") out.push("path:" + r.path.replace(/(.)\/+$/, "$1"));
  if (r.kind === "file" || r.kind === "folder") out.push("face:" + r.kind + "\0" + r.name + "\0" + r.sub);
  return out;
}

/** May `typed` be learned as a shortcut's text? */
export function learnableText(typed: string): boolean {
  const t = typed.trim();
  return t.length > 0 && t.length <= SHORTCUT_TEXT_MAX;
}

// ---- the field and the selection ------------------------------------------------

/** The field while it has the keyboard: what the reader typed, the inline
 *  fill (the whole text, typed + the rest), the selected row (-1 none: the
 *  empty field's list) and, once the arrows moved, its KEY (rows arriving
 *  later never move the selection off it), the text a row shows while the
 *  arrows are on it, whether the list is up, and a count of edits (each one
 *  selects its fill again, even onto the same text). */
export interface OmniState {
  typed: string;
  fill: string | null;
  sel: number;
  selKey: string | null;
  temp: string | null;
  open: boolean;
  edits: number;
}

export const OMNI_IDLE: OmniState = { typed: "", fill: null, sel: 0, selKey: null, temp: null, open: false, edits: 0 };

type RowKeys = readonly Pick<OmniRow, "fill" | "key">[];

export type OmniAction =
  /** The reader typed (or the field was focused): the list is ranked anew
   *  and row 1 is selected — none for the empty field's list (`zero`). */
  | { type: "type"; text: string; fill: string | null; open: boolean; zero?: boolean }
  /** ↑ / ↓ (Tab / Shift+Tab with no fill): the selection moves, wrapping, and
   *  the field shows that row's text; the list is never re-ranked. */
  | { type: "arrow"; dir: 1 | -1; rows: RowKeys }
  /** Rows arrived (a merge): the selection follows its row's key. */
  | { type: "rows"; rows: RowKeys; open?: boolean }
  /** Esc with the list up (Chrome's ladder, D1740): a row's text the arrows
   *  put in the field goes back to what was typed (its fill too) and the
   *  list stays; else the list closes and the field is what was typed. */
  | { type: "escape" }
  /** The field lost the keyboard: the list goes, and the field keeps what
   *  the reader typed — no fill, no row's text. */
  | { type: "blur" }
  /** The list goes (a pick, a blur, the tab hidden, ⌘L), the text stays. */
  | { type: "close" }
  /** A row was forgotten: the list stays up, the selection on its index
   *  (within the shorter list), the field showing that row's text. */
  | { type: "removed"; rows: RowKeys };

export function omniReducer(s: OmniState, a: OmniAction): OmniState {
  switch (a.type) {
    case "type":
      return { typed: a.text, fill: a.fill, sel: a.zero ? -1 : 0, selKey: null, temp: null, open: a.open, edits: s.edits + 1 };
    case "arrow": {
      const n = a.rows.length;
      if (!s.open || !n) return s;
      const sel = s.sel < 0 ? (a.dir > 0 ? 0 : n - 1) : (s.sel + a.dir + n) % n;
      // Row 1 of a typed list is the reader's own text (and its fill).
      const temp = sel === 0 && s.typed !== "" ? null : a.rows[sel].fill;
      return { ...s, sel, selKey: a.rows[sel].key, temp };
    }
    case "rows": {
      const n = a.rows.length;
      const open = a.open ?? s.open;
      if (!n) return { ...s, open: false, sel: s.sel < 0 ? -1 : 0, selKey: null, temp: null };
      if (s.selKey === null) return { ...s, open, sel: Math.min(s.sel, n - 1) };
      const at = a.rows.findIndex((r) => r.key === s.selKey);
      return { ...s, open, sel: at === -1 ? Math.min(s.sel, n - 1) : at };
    }
    case "escape":
      if (s.temp !== null) return { ...s, temp: null, sel: s.typed === "" ? -1 : 0, selKey: null };
      return s.open ? { ...s, open: false, fill: null, temp: null, sel: 0, selKey: null } : s;
    case "blur":
      return s.open || s.fill !== null || s.temp !== null ? { ...s, open: false, fill: null, temp: null, sel: 0, selKey: null } : s;
    case "close":
      return s.open ? { ...s, open: false, temp: null, selKey: null } : s;
    case "removed": {
      const n = a.rows.length;
      if (!n) return { ...s, open: false, temp: null, sel: 0, selKey: null };
      if (s.sel < 0) return s;
      const sel = Math.min(s.sel, n - 1);
      const arrowed = !(sel === 0 && s.typed !== "");
      return { ...s, sel, selKey: arrowed ? a.rows[sel].key : null, temp: arrowed ? a.rows[sel].fill : null };
    }
  }
}

/** What the field shows. */
export function shownText(s: OmniState): string {
  return s.temp ?? s.fill ?? s.typed;
}

/** InputEvent types after which nothing fills in (the reader took text away,
 *  or brought it whole). */
const NO_INLINE_INPUT = new Set(["deleteContentBackward", "deleteContentForward", "deleteWordBackward", "deleteWordForward", "deleteSoftLineBackward", "deleteSoftLineForward", "deleteByCut", "insertFromPaste", "insertFromDrop", "insertCompositionText", "insertFromComposition"]);

/** May this edit fill in? Not after a deletion, a paste or a drop, not mid-
 *  composition, and only with the caret at the end of the text. */
export function inlineAllowed(e: { inputType?: string; isComposing?: boolean }, caret: number | null, length: number): boolean {
  if (e.isComposing) return false;
  if (e.inputType && NO_INLINE_INPUT.has(e.inputType)) return false;
  return caret === length;
}
