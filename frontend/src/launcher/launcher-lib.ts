// The launcher's pure parts, shared by its two faces: the native ⌥Space panel's page (launcher.ts, vanilla DOM)
// and the shell's in-app search (shell/search/InAppSearch.tsx, React; SPEC §57). One copy of what a row IS on screen
// — the list order, the subtitle, the digit hint, the section a row sits under, the empty copy and the glyphs — so
// the two can never read differently. No DOM and no fetch here: both callers own their own.
import type { DockFace } from "../dock/lib";
import { initialsOf, tintIndex } from "../platform/ui/appstore/icon-tint";

export interface LauncherRow {
  kind?: "app" | "appfile" | "file" | "folder" | "bot" | "home" | "bots" | "canvas" | "new-canvas" | "s3" | "task";
  /** An `s3` row (launcher.py `_remote_row`): a folder in the bucket rather than an object. */
  is_dir?: boolean;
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
  /** A bot row that is an expert (launcher.py `_expert_rows`). */
  expert?: boolean;
  /** A task row's own listing fields (launcher.py `task_results`): what the shell's task door (tasks-lib
   *  `taskHref`) reads, so the in-app search opens a task where every other door does. `url` is the Tasks page
   *  with its chat beside it, for a host that can only open a path (the native panel). */
  task?: TaskDoorFields;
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
}

/** The reply as one list to select from. Empty query: apps, then files, then the bottom rows — last, so
 *  <modifier>+0 and the footer read the same. Typed query: the server already ranked the bottom rows among the
 *  apps, so its order stands, then the bots, the tasks, the files, then the S3 bucket rows (bots, tasks and S3
 *  rows are only ever sent for a typed query). */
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
  // A bot has no path to show: its status when it is not idle (the Dock bubble's rule, dock/lib bubbleText); an
  // expert says so.
  if (app.kind === "bot") return app.status && app.status !== "idle" ? app.status : app.expert ? "Expert" : "";
  // A task: its number and where it stands.
  if (app.kind === "task") return [app.id, taskStatusWord(app.status)].filter(Boolean).join(" · ");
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

export type RowSection = "" | "apps" | "bots" | "tasks" | "files" | "remote";

/** Which group a row is drawn in: "" for a bottom row, else apps (apps, canvases), bots, tasks, files, or the S3
 *  rows. Every group but the apps gets a header (`SECTION_TITLE`) above its first row. */
export function rowSection(app: LauncherRow): RowSection {
  if (app.home) return "";
  if (app.kind === "s3") return "remote";
  if (app.kind === "bot") return "bots";
  if (app.kind === "task") return "tasks";
  return app.kind === "file" || app.kind === "folder" ? "files" : "apps";
}

/** A group's header, or "" for one drawn without (the apps, the bottom rows). */
export const SECTION_TITLE: Record<RowSection, string> = {
  "": "", apps: "", bots: "Bots", tasks: "Tasks", files: "Files", remote: "S3",
};

/** Is there nothing to show? Under an empty query the bottom rows are always there, so "nothing" is nothing but
 *  them; under a typed query they are ranked results like any other, so only a bare list is empty. */
export function listIsEmpty(rows: readonly LauncherRow[], query: string): boolean {
  return query.trim() ? rows.length === 0 : !rows.some((a) => !a.home);
}

export function emptyCopy(text: string, filesReason: string): { line: string; tip: string } {
  const line = text ? `No app, task, bot or file matches “${text}”` : "Nothing opened yet";
  let tip = "";
  if (!text) tip = "Type to search every app in your workspace, your tasks, bots and experts, and the files and folders in your home"
    + " (and your canvases and indexed S3 buckets, with Canvases on).";
  else if (filesReason === "scanning") tip = "The file index is still scanning — files appear once it has covered your home folder.";
  else if (filesReason) tip = "Files are searched from the index; your home folder is not indexed yet (Preferences → Index).";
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
// "Create canvas <name>": a plus.
export const NEW_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'
  + '<path d="M12 5v14M5 12h14"/></svg>';

/** The line-drawn glyph a file, folder, S3, task or "Create canvas" row wears; null for a row that wears an icon,
 *  a face or a tile instead (a canvas wears `canvasTile`). */
export function rowGlyph(app: LauncherRow): string | null {
  if (app.kind === "new-canvas") return NEW_SVG;
  if (app.kind === "task") return TASK_SVG;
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
