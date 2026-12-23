// The launcher's pure parts, shared by its two faces: the native ⌥Space panel's page (launcher.ts, vanilla DOM)
// and the shell's in-app search (shell/search/InAppSearch.tsx, React; SPEC §57). One copy of what a row IS on screen
// — the list order, the subtitle, the digit hint, the section a row sits under, the empty copy and the glyphs — so
// the two can never read differently. No DOM and no fetch here: both callers own their own.
import { botStatusWords } from "../platform/lib/bot-status";
import type { DockFace } from "../dock/lib";
import { initialsOf, tintIndex } from "../platform/ui/appstore/icon-tint";

export interface LauncherRow {
  kind?: "app" | "appfile" | "file" | "folder" | "bot" | "home" | "bots" | "canvas" | "new-canvas" | "s3" | "task" | "page" | "weburl";
  /** An `s3` row (launcher.py `_remote_row`): a folder in the bucket rather than an object. */
  is_dir?: boolean;
  /** A browser profile's site folder (`isSiteRow`). */
  site?: boolean;
  home?: boolean;
  /** A canvas row's Fused environment (launcher.py `_canvas_row`): the subtitle, since a prod and an unstable
   *  clone can share a name. */
  env?: string;
  id?: string;
  path: string;
  url?: string | null;
  name?: string;
  title?: string | null;
  icon?: string | null;
  face?: DockFace | null;
  status?: string;
  running?: boolean;
  /** A bot row whose bot handed its browser to the reader (dock.py `_bot_rows`, routes.py's `needs_you`; D1639):
   *  blocked, though its status reads `paused`. */
  needs_you?: boolean;
  /** A bot row that is an expert (launcher.py `_expert_rows`). */
  expert?: boolean;
  /** A task row's own listing fields (launcher.py `task_results`): what the shell's task door (tasks-lib
   *  `taskHref`) reads, so the in-app search opens a task where every other door does. `url` is the Tasks page
   *  with its chat beside it, for a host that can only open a path (the native panel). */
  task?: TaskDoorFields;
  /** A `page` row's grey line (launcher.py `page_rows`): its path, or "Preferences" for a settings group. */
  subtitle?: string;
  /** A file's size in bytes (launcher.py, the palette and `:file` replies only; null when unknown). */
  size?: number | null;
  /** When the row was last opened, epoch seconds (the palette's recents; null for a canvas, which has no history). */
  opened_at?: number | null;
  recent?: boolean;
  pinned?: boolean;
}
export interface TaskDoorFields {
  key: string;
  session_id?: string | null;
  target?: string;
  project?: string;
  entry?: string;
  entry_origin?: string;
  canvas?: { env: string; name: string; file: string } | null;
  status?: string;
}
export interface LauncherReply {
  apps?: LauncherRow[];
  bots?: LauncherRow[];
  tasks?: LauncherRow[];
  files?: LauncherRow[];
  files_reason?: string;
  remote?: LauncherRow[];
  /** `view=palette`, empty query: the four recents lists (launcher.py `palette_recents`). */
  recents?: { canvases?: LauncherRow[]; files?: LauncherRow[]; apps?: LauncherRow[]; tasks?: LauncherRow[] };
  /** `view=palette`, typed query: one ranked list (launcher.py `mixed_rank`). */
  mixed?: LauncherRow[];
  /** `type=page` (Cmd+K's Pages filter): every page, or the ones the text matches (launcher.py `page_results`). */
  pages?: LauncherRow[];
  /** `type=file`: how many hits the server fetched, and whether that hit its cap. */
  files_total?: number;
  files_more?: boolean;
}

// ---- type filters ---------------------------------------------------------------------------

/** `page` is Cmd+K's Pages filter only: the native panel does not offer it. */
export type FilterType = "app" | "canvas" | "file" | "task" | "bot" | "s3" | "page";
export const FILTERS: readonly { type: FilterType; label: string }[] = [
  { type: "app", label: "Apps" },
  { type: "canvas", label: "Canvases" },
  { type: "file", label: "Files" },
  { type: "task", label: "Tasks" },
  { type: "bot", label: "Bots" },
  { type: "s3", label: "S3" },
  { type: "page", label: "Pages" },
];
const SINGULAR: Record<FilterType, string> = { app: "app", canvas: "canvas", file: "file", task: "task", bot: "bot", s3: "S3", page: "page" };
export const filterLabel = (f: FilterType): string => FILTERS.find((x) => x.type === f)!.label;

/** The one type a word names among the filters a host offers (none: all): exactly a type, or a prefix of exactly one. */
function filterOf(word: string, offered: readonly FilterType[] = FILTERS.map((f) => f.type)): FilterType | null {
  const w = word.toLowerCase() === "pages" ? "page" : word.toLowerCase();
  if (!w) return null;
  const types = FILTERS.map((f) => f.type).filter((t) => offered.includes(t));
  const exact = types.find((t) => t === w);
  if (exact) return exact;
  const hits = types.filter((t) => t.startsWith(w));
  return hits.length === 1 ? hits[0] : null;
}

/** `:file foo` → the file filter and "foo". While the word is still being typed (`:fi`, no space yet) the filter is
 *  only `pending` (the chip shows it). A `:` + an unknown word, or a type the host does not `offered`, is plain text. */
export function parseFilter(text: string, offered?: readonly FilterType[]): { filter: FilterType | null; rest: string; pending: FilterType | null } {
  const m = /^:([A-Za-z0-9]+)(\s|$)([\s\S]*)$/.exec(text);
  if (!m) return { filter: null, rest: text, pending: null };
  const f = filterOf(m[1], offered);
  if (!f) return { filter: null, rest: text, pending: null };
  if (m[2] === "") return { filter: null, rest: text, pending: f };
  return { filter: f, rest: m[3], pending: null };
}

/** The filter menu: while the field is `:` + letters/digits with no space, the offered types that word starts
 *  (bare `:` lists all), in FILTERS order. null when the text is anything else or no offered type matches. */
export function filterChoices(text: string, offered: readonly FilterType[] = FILTERS.map((f) => f.type)): FilterType[] | null {
  const m = /^:([A-Za-z0-9]*)$/.exec(text);
  if (!m) return null;
  const raw = m[1].toLowerCase();
  const w = raw === "pages" ? "page" : raw;
  const hits = FILTERS.map((f) => f.type).filter((t) => offered.includes(t) && t.startsWith(w));
  return hits.length ? hits : null;
}

/** The words a query asks for, lowercased: split on whitespace and `*` (so `*.parquet` is `.parquet`). */
export function matchTokens(query: string): string[] {
  return query.toLowerCase().split(/[\s*]+/).filter(Boolean);
}

/** `text` cut into runs, `hit` where a token occurs (case-blind, every occurrence, overlaps merged). Parts, never HTML. */
export function highlightParts(text: string, tokens: readonly string[]): { text: string; hit: boolean }[] {
  const toks = tokens.filter(Boolean);
  if (!text || !toks.length) return text ? [{ text, hit: false }] : [];
  const low = text.toLowerCase();
  const ranges: [number, number][] = [];
  for (const t of toks) {
    const needle = t.toLowerCase();
    for (let at = low.indexOf(needle); at !== -1; at = low.indexOf(needle, at + 1)) ranges.push([at, at + needle.length]);
  }
  if (!ranges.length) return [{ text, hit: false }];
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  const out: { text: string; hit: boolean }[] = [];
  let pos = 0;
  for (const [a, b] of merged) {
    if (a > pos) out.push({ text: text.slice(pos, a), hit: false });
    out.push({ text: text.slice(a, b), hit: true });
    pos = b;
  }
  if (pos < text.length) out.push({ text: text.slice(pos), hit: false });
  return out;
}

/** `97 KB`, `4.1 MB`, `1.0 KB`: binary steps like platform/lib/format `formatSize` (one decimal under 10, none above);
 *  "" for no size. Local: the launcher entry stays free of that module's imports. */
export function formatSize(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes;
  let u = -1;
  do { v /= 1024; u++; } while (v >= 1024 && u < units.length - 1);
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[u]}`;
}

/** `6m`, `3h`, `2d` since an epoch-seconds time; "" for none. */
export function formatAge(epochSeconds: number | null | undefined, nowMs: number): string {
  if (typeof epochSeconds !== "number" || !Number.isFinite(epochSeconds)) return "";
  const s = Math.max(0, nowMs / 1000 - epochSeconds);
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** A browser site's row: its folder in a profile, which the server marks while Browser is on (launcher.py `_file_row`;
 *  D1816), or an old `<site>.fusedsite` file, which it then names by its site. */
export function isSiteRow(row: LauncherRow): boolean {
  if (row.site) return true;
  const ext = /\.fusedsite$/i;
  return row.kind === "file" && ext.test(row.path) && !!row.name && !ext.test(row.name);
}

/** The word the palette's meta column says for a row in a mixed list. */
export function typeLabel(row: LauncherRow): string {
  if (row.home) return "";
  switch (row.kind) {
    case "app": case "appfile": return "App";
    case "canvas": case "new-canvas": return "Canvas";
    case "task": return "Task";
    case "bot": return "Bot";
    case "file": return isSiteRow(row) ? "Site" : "File";
    case "folder": return isSiteRow(row) ? "Site" : "Folder";
    case "s3": return "S3";
    case "page": return "Page";
    default: return "";
  }
}

export type GlyphKind = "folder" | "table" | "code" | "geo" | "doc" | "file";
const EXT_KIND: Record<string, GlyphKind> = Object.create(null);
for (const e of "parquet csv tsv xlsx xls arrow feather duckdb sqlite db".split(" ")) EXT_KIND[e] = "table";
for (const e of "py ts tsx js jsx mjs json toml yaml yml sh sql html css rs go ipynb".split(" ")) EXT_KIND[e] = "code";
for (const e of "geojson tif tiff shp gpkg pmtiles fgb kml gpx".split(" ")) EXT_KIND[e] = "geo";
for (const e of "md txt pdf docx doc rtf".split(" ")) EXT_KIND[e] = "doc";

/** Which line glyph a file row wears, by extension. */
export function fileGlyphKind(name: string, isDir: boolean): GlyphKind {
  if (isDir) return "folder";
  const dot = name.lastIndexOf(".");
  return (dot > 0 && EXT_KIND[name.slice(dot + 1).toLowerCase()]) || "file";
}

const GS = 'fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" stroke-linecap="round"';
const g16 = (body: string) => `<svg viewBox="0 0 16 16">${body}</svg>`;
/** The palette's file glyphs (16px, 1.3 stroke). */
export const GLYPH_SVG: Record<GlyphKind, string> = {
  file: g16(`<path d="M4 2h5l3 3v9H4z" ${GS}/><path d="M9 2v3h3" ${GS}/>`),
  doc: g16(`<path d="M4 2h5l3 3v9H4z" ${GS}/><path d="M9 2v3h3" ${GS}/>`),
  table: g16(`<rect x="2.5" y="3" width="11" height="10" rx="1.5" ${GS}/><path d="M2.5 6.5h11M2.5 9.8h11M6.5 3v10" ${GS}/>`),
  code: g16(`<path d="M5.5 5 2.5 8l3 3M10.5 5l3 3-3 3M9 3.5 7 12.5" ${GS}/>`),
  geo: g16(`<path d="M2.5 4.5 6 3l4 1.5L13.5 3v8.5L10 13l-4-1.5L2.5 13z" ${GS}/><path d="M6 3v8.5M10 4.5V13" ${GS}/>`),
  folder: g16(`<path d="M2 4.5h4l1.5 1.5H14v6.5H2z" ${GS}/>`),
};

/** The reply as one list to select from. Empty query: apps, then files, then the bottom rows — last, so
 *  <modifier>+0 and the footer read the same. Typed query: the server already ranked the bottom rows among the
 *  apps, so its order stands, then the bots, the tasks, the files, then the S3 bucket rows (bots, tasks and S3
 *  rows are only ever sent for a typed query). */
// A URL typed or pasted into the field (cmd+K): offered as a row that opens a
// browser tab (the host turns `kind:"weburl"` into a browser page — the view
// does not know shell URLs). A plain word is not a URL; a host with a dot, or
// an explicit http(s):// scheme, is. `url` carries the raw address with a
// scheme ensured; the host builds the browser page from it.
const WEB_URL_RE = /^(https?:\/\/)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d+)?([/?#]\S*)?$/i;
export function webUrlRow(text: string): LauncherRow | null {
  const t = text.trim();
  if (!t || /\s/.test(t) || !WEB_URL_RE.test(t)) return null;
  const url = /^https?:\/\//i.test(t) ? t : "https://" + t;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return null;
  }
  if (!host.includes(".")) return null;
  return { kind: "weburl", path: "", url, title: t, subtitle: "Open in browser" };
}

export function orderRows(data: LauncherReply, text: string): {
  apps: LauncherRow[]; files: LauncherRow[]; remote: LauncherRow[]; filesReason: string; rows: LauncherRow[];
} {
  const list = (v: LauncherRow[] | undefined) => (Array.isArray(v) ? v : []);
  const apps = list(data.apps);
  const files = list(data.files);
  const remote = list(data.remote);
  const all = list(data.bots).concat(list(data.tasks), files, remote);
  const rows = text.trim()
    ? apps.concat(all)
    : apps.filter((a) => !a.home).concat(all, apps.filter((a) => a.home));
  return { apps, files, remote, filesReason: String(data.files_reason || ""), rows };
}

/** The palette's list. Empty field, no filter: the recents — canvases, files, apps, tasks, each under its title (`sections`
 *  maps the first row's index to it). Typed, no filter: the server's one mixed list (the grouped order if an older
 *  server sent none). A filter: that group's rows as the normal keys carry them. */
export function paletteRows(data: LauncherReply, text: string, filter: FilterType | null): {
  rows: LauncherRow[]; sections: Map<number, string>;
} {
  const list = (v: LauncherRow[] | undefined) => (Array.isArray(v) ? v : []);
  const sections = new Map<number, string>();
  if (filter === "page") return { rows: list(data.pages), sections };
  if (filter && !text.trim()) {
    // A chip with nothing typed: that type's recents (the server's `recents`), no section head — the chip names it.
    const rk: "apps" | "canvases" | "files" | "tasks" | undefined =
      ({ app: "apps", canvas: "canvases", file: "files", task: "tasks" } as const)[filter as "app" | "canvas" | "file" | "task"];
    return { rows: rk ? list((data.recents || {})[rk]) : list(filter === "bot" ? data.bots : data.remote), sections };
  }
  if (filter) {
    const key = { app: "apps", canvas: "apps", file: "files", task: "tasks", bot: "bots", s3: "remote" }[filter] as
      "apps" | "files" | "tasks" | "bots" | "remote";
    return { rows: list(data[key]), sections };
  }
  if (text.trim()) return { rows: Array.isArray(data.mixed) ? data.mixed : orderRows(data, text).rows, sections };
  const rows: LauncherRow[] = [];
  const rec = data.recents || {};
  const files = list(rec.files);
  for (const [title, group] of [["Canvases", rec.canvases], ["Files", files.filter((r) => !isSiteRow(r))], ["Sites", files.filter(isSiteRow)], ["Apps", rec.apps], ["Tasks", rec.tasks]] as const) {
    const g = list(group);
    if (!g.length) continue;
    sections.set(rows.length, title);
    rows.push(...g);
  }
  return { rows, sections };
}

const SEP = /[\\/]/;
/** A path with the home folder shortened to `~`. Given `home` (the shell's `config.home`), that folder only, on
 *  either separator and, for a drive path, case-blind — so a Windows `C:\Users\me` or a Linux `/home/me` shortens
 *  too. Without it (the native panel, which has always done this), the known home spellings: macOS
 *  `/Users/<name>` and a Windows `C:\Users\<name>` / `C:/Users/<name>`. What follows keeps its own separators. */
export function tildePath(p: string, home?: string | null): string {
  const s = p || "";
  const h = (home || "").replace(/[\\/]+$/, "");
  if (h && h.length > 1) {
    const drive = /^[A-Za-z]:/.test(h);
    const norm = (x: string) => (drive ? x.replace(/\\/g, "/").toLowerCase() : x);
    const head = s.slice(0, h.length);
    const rest = s.slice(h.length);
    const sep = drive ? SEP : /\//;
    return norm(head) === norm(h) && (rest === "" || sep.test(rest[0])) ? "~" + rest : s;
  }
  return s.replace(/^\/Users\/[^/]+/, "~").replace(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+/i, "~");
}

/** A file row's folder: its path (always the canonical forward-slash form, launcher.py `_file_row`, Windows
 *  included) up to the last "/" — "/" for a top-level one. A backslash is a legal POSIX filename character, so it
 *  is not a separator here. */
export function parentPath(p: string): string {
  return p.replace(/\/[^/]*$/, "") || "/";
}

// @apps/canvases/api ENV_NAMES labels, copied: the launcher entry must not pull the canvases app into its bundle
// for two strings.
const ENV_LABELS: Record<string, string> = { unstable: "Unstable", staging: "Staging", prod: "Fused prod", custom: "On-prem" };

/** The grey line beside a row's name. */
export function rowSubtitle(app: LauncherRow, home?: string | null): string {
  if (app.home) return app.kind === "bots" ? "Open your bots" : "Open the shell";
  // A canvas says which Fused it was cloned from, not its clone folder: the name is the title already.
  if (app.kind === "canvas") return (ENV_LABELS[app.env || ""] || app.env || "") + " canvas";
  // "Create canvas <name>" (launcher.py `new_canvas_row`): where it will be made.
  if (app.kind === "new-canvas") return "New " + (ENV_LABELS[app.env || ""] || app.env || "") + " canvas";
  // A bot has no path to show: its status in every surface's words (platform/lib/bot-status, D1691; idle says
  // nothing — the Dock bubble's rule, dock/lib bubbleText); an expert says so.
  if (app.kind === "bot") return botStatusWords(app.status) || (app.expert ? "Expert" : "");
  // A task: its number and where it stands.
  if (app.kind === "task") return [app.id, taskStatusWord(app.status)].filter(Boolean).join(" · ");
  // A page: its path, or the settings it sits under.
  if (app.kind === "page") return app.subtitle || app.url || "";
  // A site names its browser profile (its folder's name), never a path.
  if (isSiteRow(app)) return parentPath(app.path).replace(/^.*\//, "");
  // A file row names its folder: the name is already the title.
  if (app.kind === "file" || app.kind === "folder") return tildePath(parentPath(app.path), home);
  // A bucket row names the folder it sits in, as an address: the bucket's own row reads as the bucket.
  if (app.kind === "s3") {
    const parent = app.path.replace(/\/+$/, "").replace(/\/[^/]*$/, "/");
    return parent === "s3://" ? "S3 bucket" : parent;
  }
  return tildePath(app.path, home);
}

/** The digit a row answers to. Under an empty query the shell home is <modifier>+0 (the global shortcut too), the
 *  Bots row has none, and the rest count 1–9 by position. Under a typed query every row — the bottom rows
 *  included, wherever they ranked — is its position: the keydown handler opens `rows[digit - 1]`, so the hint
 *  says the same. `sym` is the row modifier as drawn ("⌥", "Alt+"). */
export function rowHint(rows: readonly LauncherRow[], i: number, query: string, sym: string): string {
  const row = rows[i];
  if (row?.home && !query.trim()) return row.kind === "bots" ? "" : sym + "0";
  return i < 9 ? sym + (i + 1) : "";
}

/** A task status as a word (the Workspace's `statusWord`, without the facts only the full listing has). */
export function taskStatusWord(status: string | undefined): string {
  switch (status) {
    case "upcoming": return "Upcoming";
    case "queued": return "Queued";
    case "in_progress": return "Running";
    case "needs_attention": return "Needs attention";
    case "blocked": return "Blocked";
    case "archived": return "Archived";
    case undefined: case "": return "";
    default: return "Done";
  }
}

export type RowSection = "" | "apps" | "bots" | "tasks" | "files" | "remote" | "pages";

/** Which group a row is drawn in: "" for a bottom row, else apps (apps, canvases), bots, tasks, files, or the S3
 *  rows. Every group but the apps gets a header (`SECTION_TITLE`) above its first row. */
export function rowSection(app: LauncherRow): RowSection {
  if (app.home) return "";
  if (app.kind === "s3") return "remote";
  if (app.kind === "bot") return "bots";
  if (app.kind === "task") return "tasks";
  if (app.kind === "page") return "pages";
  return app.kind === "file" || app.kind === "folder" ? "files" : "apps";
}

/** A group's header, or "" for one drawn without (the apps, the bottom rows). */
export const SECTION_TITLE: Record<RowSection, string> = {
  "": "", apps: "", bots: "Bots", tasks: "Tasks", files: "Files", remote: "S3", pages: "Pages",
};

/** Is there nothing to show? Under an empty query the bottom rows are always there, so "nothing" is nothing but
 *  them; under a typed query they are ranked results like any other, so only a bare list is empty. */
export function listIsEmpty(rows: readonly LauncherRow[], query: string): boolean {
  return query.trim() ? rows.length === 0 : !rows.some((a) => !a.home);
}

const SCANNING_TIP = "The file index is still scanning — files appear once it has covered your home folder.";
const UNINDEXED_TIP = "Files are searched from the index; your home folder is not indexed yet (Preferences → Index).";

export function emptyCopy(
  text: string,
  filesReason: string,
  opts: { filter?: FilterType | null; palette?: boolean } = {},
): { line: string; tip: string } {
  if (opts.filter) {
    const f = opts.filter;
    const tip = f === "file" && text && filesReason ? (filesReason === "scanning" ? SCANNING_TIP : UNINDEXED_TIP) : "";
    return { line: text ? `No ${SINGULAR[f]} matches “${text}”` : `Type to search ${filterLabel(f).toLowerCase()}…`, tip };
  }
  const line = text ? (opts.palette ? `No matches for “${text}”` : `No app, task, bot or file matches “${text}”`) : "Nothing opened yet";
  let tip = "";
  if (!text) tip = opts.palette ? "" : "Type to search every app in your workspace, your tasks, bots and experts, and the files and folders in your home (and your canvases and indexed S3 buckets, with Canvases on).";
  else if (filesReason === "scanning") tip = SCANNING_TIP;
  else if (filesReason) tip = UNINDEXED_TIP;
  return { line, tip };
}

/** A letter tile's hue for a row with no icon (FNV-1a over the name). */
export function monogramHue(name: string): number {
  let h = 2166136261;
  for (const c of name) { h ^= c.codePointAt(0)!; h = Math.imul(h, 16777619); }
  return (h >>> 0) % 360;
}
export const monogramLetter = (name: string): string => (name.trim()[0] || "?").toUpperCase();

export const FILE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">'
  + '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
export const FOLDER_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">'
  + '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
// A task: a speech bubble, the chat it is.
export const TASK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">'
  + '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-4.8A8 8 0 1 1 21 12z"/></svg>';
// A page: a window with its title bar.
export const PAGE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">'
  + '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M3.5 9.5h17"/></svg>';
// "Create canvas <name>": a plus.
export const NEW_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'
  + '<path d="M12 5v14M5 12h14"/></svg>';

/** The line-drawn glyph a file, folder, S3, task or "Create canvas" row wears; null for a row that wears an icon,
 *  a face or a tile instead (a canvas wears `canvasTile`). */
export function rowGlyph(app: LauncherRow): string | null {
  if (app.kind === "new-canvas") return NEW_SVG;
  if (app.kind === "task") return TASK_SVG;
  if (app.kind === "page") return PAGE_SVG;
  const sect = rowSection(app);
  if (sect !== "files" && sect !== "remote") return null;
  return app.kind === "folder" || (app.kind === "s3" && app.is_dir) ? FOLDER_SVG : FILE_SVG;
}

/** A canvas row's initials tile — the one the sidebar, the tab strip and Home's icons grid draw (CanvasTile, the
 *  soft wash): the same initials and the same tint (`--lv-tint-<n>`), both from the canvas NAME, so a canvas wears
 *  one colour on every surface. Null for any other row. */
export function canvasTile(app: LauncherRow): { initials: string; tint: number } | null {
  if (app.kind !== "canvas") return null;
  const name = app.name || "";
  return { initials: initialsOf(name), tint: tintIndex(name) };
}

/** A bottom row's artwork scale: the bots artwork (1024 px, scale 1024/824) for the Bots row, Fused Render's
 *  sparkle card (scale 1/0.88) for the home, so the card fills the box and its radius clips the margin. */
export const homeIconScale = (row: LauncherRow): string => (row.kind === "bots" ? "124.3%" : "113.7%");

const SYM: Record<string, string> = { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘" };
const WORD: Record<string, string> = { ctrl: "Ctrl", alt: "Alt", shift: "Shift", cmd: "Ctrl" };
/** The row modifier as a hint prefix: the server's display ("⌥") or its symbols on a Mac; off it, the words with
 *  a joiner ("Alt+"), the platform's chord spelling (platform.ts `chordLabel`). */
export function rowModifierSymbol(mods: readonly string[], display: string | undefined, mac: boolean): string {
  if (mac) return display || mods.map((m) => SYM[m] || m).join("");
  return mods.map((m) => WORD[m] || m).join("+") + "+";
}

/** Are exactly the row modifier's keys held? `cmd` is ⌘ on a Mac; off it there is no ⌘, so it reads as Ctrl. */
export function rowModsHeld(
  e: { ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean },
  mods: readonly string[],
  mac = true,
): boolean {
  const want = new Set(mac ? mods : mods.map((m) => (m === "cmd" ? "ctrl" : m)));
  const held: Record<string, boolean> = { ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, cmd: e.metaKey };
  return Object.keys(held).every((m) => held[m] === want.has(m));
}
