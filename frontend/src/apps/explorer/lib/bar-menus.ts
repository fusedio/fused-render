// The item lists for the explorer's menus: the kebab (`⋮`), the crumb bar's
// right-click, the listing's background right-click and a listing row's
// right-click. Plain builders taking their rows as data, because there are no
// React component tests here: a menu's shape is only checkable when the list
// is a function of its inputs. bar-menus.test.ts pins one shape per kind.
//
// ONE MENU PER KIND (owner, 2026-12-08). A plain folder, an app folder, a
// canvas folder and a file each have ONE arrangement, and every surface that
// shows that thing shows it: the folder's kebab, the listing background, the
// crumb bar over it and its own row in the parent listing all go through
// `entryMenu(kind, rows)`. The rows themselves are not written out here — the
// folder/file ops come from useFileOps / Preview's usePreviewFileMenu (their
// clipboard, dialogs and refetch), the app rows from EntryActionsMenu — so no
// surface can grow a private copy. A surface leaves out what it cannot offer
// (the kebab has no Delete/Cut/Copy; an S3 folder has nothing that writes),
// and gets the same order for what it does fill.
import type { MenuEntry, MenuItem } from "@platform/ui/ContextMenu";
import { MenuIcons } from "@platform/ui/MenuIcons";
import { dirname, normDir } from "@apps/explorer/lib/fs-actions";
import { encodeFsPathSegments } from "@platform/lib/path-url";
import { worstSeverity } from "@platform/ui/appdoctor-lib";
import type { AppCheck } from "@platform/lib/api";

// The pieces of config a folder-rename decision needs — both optional because
// the guard must fail CLOSED (no Rename offered) before /api/config has
// answered, rather than briefly show a Rename that then can't act on the real
// home path.
export interface RenameBaseGuard {
  home?: string;
}

// Whether the CURRENT folder (not a row inside it) may be renamed from the
// crumb bar / folder background menu. False for:
//   - the filesystem root (its own parent, per fs-actions.dirname)
//   - the home folder (~) — the sidebar, bookmarks and countless "~/…" paths
//     assume it never moves
// Nothing else is special-cased: an ordinary folder anywhere else is
// rename-able like any other.
function stripSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

export function canRenameBase(dir: string, guard: RenameBaseGuard): boolean {
  const norm = normDir(dir);
  const parent = dirname(norm);
  if (parent === norm) return false; // filesystem root
  // FAILS CLOSED until the config has answered (bugbot, PR #1049): with no
  // home known, this cannot tell a renameable folder from the one it must
  // never move, so it offers nothing rather than everything.
  if (guard.home === undefined) return false;
  // Compared with trailing slashes stripped on BOTH sides: `dirname` strips
  // them, a config value might carry one (review, PR #1049).
  const home = stripSlash(guard.home);
  if (norm === home) return false;
  return true;
}

// WHAT A FOLDER (OR FILE) IS, for the menu: the kind picks the arrangement.
//   plain   any folder that is neither of the two below
//   app     a folder with an entry page (GET /api/apps/entry, D301)
//   canvas  a canvas folder, `<fused_dir>/canvas/<env>/<scope>/<name>` (see
//           `canvasCloneOf`)
//   file    any file
//   appFile an app's entry page: its folder's app menu
//   canvasFile a canvas folder's canvas.toml: its folder's canvas menu
//   profile a browser profile's folder (lib/browser-entries, D1742)
//   site    an old site file, `<site key>.fusedsite` (D1742); a site's folder is
//           plain, with the site's own rows first (D1816, `siteFolderRows`)
export type EntryKind = "plain" | "app" | "canvas" | "file" | "appFile" | "canvasFile" | "profile" | "site";

// The rows a surface hands `entryMenu`, by role. Every one optional: a surface
// fills what it may offer and the arrangement is the builder's.
//   open       the open-type rows other than "Open in": Open, Open as App /
//              Open as Canvas · Open in Workbench, Open With ▸ — in the order
//              given
//   openIn     the "Open in ▸" submenu (plain folder / file only)
//   reveal     a flat "Reveal in Finder" (app / canvas only, in Open in's place)
//   bot        Send to bot…
//   share      Share… (the app sheet or the file's own), Download app /
//              Download canvas
//   rename, duplicate
//   create     New Folder…, New File…
//   clipboard  Cut, Copy, Paste
//   copyPath, refresh, compress
//   link       Copy link (a site file)
//   remove     Delete
//   settings   App settings (with the App Doctor dot) — always LAST
export interface EntryMenuRows {
  open?: MenuEntry[];
  openIn?: MenuItem[];
  reveal?: MenuEntry[];
  bot?: MenuEntry[];
  share?: MenuEntry[];
  rename?: MenuEntry[];
  duplicate?: MenuEntry[];
  create?: MenuEntry[];
  clipboard?: MenuEntry[];
  copyPath?: MenuEntry[];
  link?: MenuEntry[];
  refresh?: MenuEntry[];
  compress?: MenuEntry[];
  remove?: MenuEntry[];
  settings?: MenuEntry[];
}

// "Open in ▸" — ONE row whose submenu holds the elsewheres (New Tab, Finder,
// Terminal). A single elsewhere is no menu: it is flattened into
// "Open in <it>" (an S3 row, which has nothing but a new tab).
export function openInRow(items: MenuItem[] | undefined): MenuEntry[] {
  if (!items || items.length === 0) return [];
  // The arrow out of a box on every "Open in" (owner, 2026-12-09), as on
  // Open as App / Open as Canvas.
  if (items.length === 1) return [{ ...items[0], label: "Open in " + items[0].label, icon: MenuIcons.open }];
  return [{ label: "Open in", icon: MenuIcons.open, submenu: () => Promise.resolve(items) }];
}

// Groups → one flat list, a separator between consecutive NON-EMPTY groups and
// never at either end.
function grouped(groups: (MenuEntry[] | undefined)[][]): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const parts of groups) {
    const rows = parts.flatMap((p) => p ?? []);
    if (rows.length === 0) continue;
    if (out.length) out.push("separator");
    out.push(...rows);
  }
  return out;
}

// On an app the folder verbs say what they act on: the app.
function relabel(rows: MenuEntry[] | undefined, label: string): MenuEntry[] | undefined {
  return rows?.map((r) => (r === "separator" ? r : { ...r, label }));
}

// THE ARRANGEMENT, per kind (owner, 2026-12-08). Group by group:
//
//   plain   open · Open in ▸ · Send to bot… | Rename… · Duplicate |
//           New Folder… · New File… · Cut · Copy · Paste |
//           Copy path · Refresh · Compress ▸ | Delete
//   file    open · Open in ▸ · Send to bot… | Share… | Rename… · Duplicate |
//           Cut · Copy · Paste · Copy path | Delete
//   app /   Open as App | Share… · Download app | Duplicate app · Rename app… |
//   appFile Reveal in Finder · Send to bot… | (create / clipboard · Compress ▸)
//           | (Delete) | App settings
//   canvas / Open as Canvas · Open in Workbench | Download canvas |
//   canvasFile Reveal in Finder · Send to bot… | (create / clipboard ·
//           Compress ▸) | (Delete)
// An app or canvas takes no Open in ▸, Copy path or Refresh; the bracketed
// groups are only what the surface passes (a row: Cut · Copy · Paste ·
// Compress ▸ and Delete; the listing background: New Folder… · New File… ·
// Paste; the kebab and the crumb bar: neither).
//
// THE CANVAS LIST IS ONE LIST (owner, 2026-12-14): the Canvas mode's kebab,
// the listing's kebab, background and crumb bar, the folder's row, its
// canvas.toml's kebab and row and the rail all take their rows from
// canvas-rows' `canvasMenuRows` and this arrangement. Wherever the bar shows
// the folder's Canvas | Listing switch (both its modes), the folder's own
// menus leave out "Open as Canvas" — the switch is it — so "Open in
// Workbench" leads there; its rows elsewhere keep it.
//
// BROWSER PROFILES AND SITES (D1742, SPEC BT-16; lib/browser-rows fills them):
//   site    Open · Open in New Tab · Open in default browser · New task here |
//           Copy link | Delete
//   profile Open · New browser tab · Edit profile · Reveal in Finder |
//           Delete profile…
// No Rename, Duplicate, Share, Send to bot or Compress on either (D9: a site
// is the site's record; a profile is renamed in its own dialog).
export function entryMenu(kind: EntryKind, rows: EntryMenuRows): MenuEntry[] {
  if (kind === "site") return grouped([[rows.open], [rows.link], [rows.remove]]);
  if (kind === "profile") return grouped([[rows.open, rows.reveal], [rows.remove]]);
  if (kind === "canvas" || kind === "canvasFile") {
    return grouped([
      [rows.open],
      [rows.share],
      [rows.reveal, rows.bot],
      [rows.create, rows.clipboard, rows.compress],
      [rows.remove],
    ]);
  }
  if (kind === "app" || kind === "appFile") {
    // Owner, 2026-12-09: Open as App · Share… | Download … Reveal in Finder |
    // Send to bot… · App settings on the kebab and the crumb bar. A row or the
    // background keeps the first rule, then its file group between two rules,
    // and App settings closes the list beside Delete.
    const isShare = (r: MenuEntry) => r !== "separator" && r.label === "Share…";
    const lead = [rows.open, rows.share?.filter(isShare)];
    const body = [
      rows.share?.filter((r) => !isShare(r)),
      relabel(rows.duplicate, "Duplicate app"),
      relabel(rows.rename, "Rename app…"),
      rows.reveal,
    ];
    const middle = [rows.create, rows.clipboard, rows.compress];
    const settings = rows.settings;
    if (middle.every((g) => !g || g.length === 0) && !rows.remove?.length) {
      return grouped([lead, body, [rows.bot, settings]]);
    }
    return grouped([lead, [...body, rows.bot], middle, [rows.remove, settings]]);
  }
  const head = [rows.open, openInRow(rows.openIn), rows.bot];
  if (kind === "file") {
    return grouped([
      head,
      [rows.share],
      [rows.rename, rows.duplicate],
      [rows.clipboard, rows.copyPath],
      [rows.remove],
    ]);
  }
  return grouped([
    head,
    [rows.rename, rows.duplicate],
    [rows.create, rows.clipboard],
    [rows.copyPath, rows.refresh, rows.compress],
    [rows.remove],
  ]);
}

// The flat "Reveal in Finder" an app or canvas menu carries.
export function revealRow(onClick: () => void): MenuEntry[] {
  return [{ label: "Reveal in Finder", icon: MenuIcons.reveal, onClick }];
}

// A CANVAS FOLDER by its path's shape: `<fusedDir>/canvas/<env>/<scope>/<name>`
// with scope `user` (a clone), `team` or `public` (reference copies) — every
// canvas the Fused folder holds gets the canvas menu (owner, 2026-12-09). The
// folder itself, not anything in it. Null for anything else, or while
// `fusedDir` is not known yet. A folder straight under `canvas/` — an old
// canvas from before the environment folders — is a plain folder now (owner,
// 2026-12-14: one less surface; nobody new has one).
export function canvasCloneOf(
  path: string,
  fusedDir: string | undefined,
): { env: string; name: string } | null {
  const rel = underCanvasRoot(path, fusedDir);
  if (rel === null) return null;
  const m = /^([^/]+)\/(?:user|team|public)\/([^/]+)$/.exec(rel);
  return m ? { env: m[1], name: m[2] } : null;
}

// A canvas folder's scope (`canvasCloneOf`'s shape): "user" (the account's
// own), "team" or "public" (reference copies), else null.
export function canvasScopeOf(path: string, fusedDir: string | undefined): "user" | "team" | "public" | null {
  const rel = underCanvasRoot(path, fusedDir);
  if (rel === null) return null;
  const m = /^[^/]+\/(user|team|public)\/[^/]+$/.exec(rel);
  return m ? (m[1] as "user" | "team" | "public") : null;
}

function underCanvasRoot(path: string, fusedDir: string | undefined): string | null {
  if (!fusedDir) return null;
  const root = fusedDir.replace(/\/+$/, "") + "/canvas/";
  const p = path.replace(/\/+$/, "");
  return p.startsWith(root) ? p.slice(root.length) : null;
}

// Open as App's query from a preview: the current one carried over BYTE FOR
// BYTE (no URLSearchParams round trip, which re-encodes every value), with
// `_mode` set to the app's render mode — replaced when the view is on another
// mode (Code), added when the URL omits it (the default mode).
export function appOpenSearch(search: string, mode: string): string {
  const stamp = "_mode=" + encodeURIComponent(mode);
  const parts = search.replace(/^\?/, "").split("&").filter((p) => p !== "");
  const kept = parts.filter((p) => p !== "_mode" && !p.startsWith("_mode="));
  return "?" + [...kept, stamp].join("&");
}

// App settings' destination: the app's page (`/apps/<folder>`, spelled by
// hand — an app may not import shell/current-apps-lib), on its Doctor tab
// when the App Doctor has a warning or worse to show, else on the default
// (Overview: the app's live preview).
export function appSettingsUrl(dir: string, checks: AppCheck[] | null): string {
  const worst = checks ? worstSeverity(checks) : null;
  const doctor = worst === "critical" || worst === "warning";
  return "/apps/" + encodeFsPathSegments(dir) + (doctor ? "?_tab=doctor" : "");
}

/** The app page's Models tab (the menu's "AI models" row). */
export function appModelsUrl(dir: string): string {
  return "/apps/" + encodeFsPathSegments(dir) + "?_tab=models";
}

export interface CrumbActions {
  onReveal: () => void;
  onOpenInNewTab: () => void;
}

// Right-click on an ANCESTOR crumb in the path strip — a folder you are not in.
// Deliberately just two items: the only things that make sense on a folder you
// are pointing at rather than standing in are "open it elsewhere" and "hand it
// to the OS". A crumb is a navigation handle, not a row you selected, so the
// editing verbs (Rename/Cut/Paste/Delete) have no business here — they belong
// on the listing rows, which do carry the full menu (useFileOps.rowMenu).
// What this must NOT be is the bar's own folder menu — that list acts on
// the CURRENT directory (New File, Paste, Refresh), so on an ancestor crumb it
// answered about the wrong folder entirely, which is the bug this fixes.
//
// The current folder's crumb keeps the bar menu: there the two are the same
// folder, and the full list is right.
export function crumbMenu(actions: CrumbActions): MenuEntry[] {
  // The same "Open in ▸" row every other menu leads with, holding the two
  // elsewheres an ancestor answers for.
  return openInRow([
    { label: "New Tab", icon: MenuIcons.newTab, onClick: actions.onOpenInNewTab },
    { label: "Finder", icon: MenuIcons.reveal, title: "Reveal in Finder", onClick: actions.onReveal },
  ]);
}
