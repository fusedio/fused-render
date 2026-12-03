// A NEW TAB'S PAGE, the pure half (SPEC §56 WS-44, D1516; NewTab.tsx is the
// React half): what the page draws while its box is EMPTY — the sections by
// kind (Projects, Canvases, Favourites, Recent files), each one's "+" row,
// rows and "See more", and the one keyboard order they are walked in.
//
// DOM-FREE AT IMPORT, so bun can test it: the caller resolves what needs the
// router or the stores (a bookmark's fs path, a canvas's environment label,
// a row's href) and hands in plain values.

import { tabCanvas, tabKindOf, type TabKind } from "./workspace-lib";

/** At most this many rows per section; the rest are behind its "See more"
 *  (owner, 2026-11-30: three, as the sidebar lists a kind — was five). */
export const NEW_TAB_SECTION_MAX = 3;

/** A row's glyph: the strip's kind icon (an app's own icon file when it has
 *  one), or a favourite's own emoji. */
/** `canvas`: the canvas a canvas row opens — its initials tile. */
export type NewTabIcon = { kind: TabKind; src: string | null; canvas?: { env: string; name: string } | null } | { emoji: string };

export interface NewTabRow {
  /** Unique on the page: the section's id, then the item's own key. */
  key: string;
  name: string;
  /** Where it lives, dim after the name ("" when there is nothing to say):
   *  a folder spelled with `~`, or a canvas's environment. */
  location: string;
  href: string;
  /** Epoch SECONDS of the clock the section is ordered by, or null when the
   *  kind records none (the row then shows no time). */
  at: number | null;
  icon: NewTabIcon;
  /** A favourite: armed before it opens, as the sidebar's row arms it. */
  bookmark?: { id: string; url: string };
  /** A project or canvas: its folder, told to the desk as opened when the
   *  row opens (as the sidebar's row does), which is what keeps this list a
   *  list of recents. */
  deskPath?: string;
}

export type NewTabSectionId = "projects" | "canvases" | "favourites" | "recent";

/** The canvas catalog: where a canvas is made or cloned (the sidebar's
 *  "+ Canvas" door). */
export const NEW_TAB_CANVASES_PAGE = "/canvases";

export interface NewTabSection {
  id: NewTabSectionId;
  title: string;
  /** The "+" row heading the rows, as the sidebar's section has one: a page
   *  to open (`href`), or — `href` null — the New app composer, in a modal. */
  add: { key: string; label: string; href: string | null } | null;
  rows: NewTabRow[];
  /** "See more" at the section's foot, only while the kind holds more rows
   *  than are drawn: pressed, the rest of the list is shown in place, as the
   *  sidebar's open section lists a whole kind (owner, 2026-11-30). */
  more: { key: string } | null;
}

/** One row of the sidebar's desk (Projects + Canvases), as the page needs it. */
export interface NewTabDeskItem {
  path: string;
  name: string;
  href: string;
  iconUrl: string | null;
  /** When it was last used (epoch seconds; current-apps-lib `lastUsed`), or
   *  null. Projects and Canvases are listed newest first on it. */
  at: number | null;
  exists: boolean;
  /** A canvas clone: its environment's label ("Unstable", "Fused hosted"). */
  canvas: { envLabel: string } | null;
}

export interface NewTabFavourite {
  id: string;
  name: string;
  url: string;
  icon?: string;
  /** The file or folder an explorer bookmark names, else null. */
  fsPath: string | null;
  /** A canvas bookmark's environment label, else null. */
  envLabel: string | null;
  missing: boolean;
}

export interface NewTabRecent {
  url: string;
  fsPath: string;
  title?: string;
  /** ISO time of the last open (the recents store's own). */
  openedAt: string;
}

export interface NewTabInput {
  home: string;
  canvasesOn: boolean;
  /** The desk in the sidebar's order (the server's, by recency). */
  desk: readonly NewTabDeskItem[];
  /** The bookmarks in the sidebar's order. */
  favourites: readonly NewTabFavourite[];
  /** The recent files, newest first. */
  recents: readonly NewTabRecent[];
}

/** `~` for the home folder, as the sidebar spells a path. */
export function homeRelative(fsPath: string, home: string): string {
  if (home && (fsPath === home || fsPath.startsWith(home + "/"))) return "~" + fsPath.slice(home.length);
  return fsPath;
}

function lastSegment(fsPath: string): string {
  const parts = fsPath.split("/").filter((s) => s.length > 0);
  return parts.length ? parts[parts.length - 1] : fsPath;
}

/** The folder `fsPath` sits in, `~`-spelled — the row's location (its own
 *  name is already the row's name). "" for a root. */
export function parentLocation(fsPath: string, home: string): string {
  const trimmed = fsPath.replace(/\/+$/, "");
  const cut = trimmed.lastIndexOf("/");
  if (cut <= 0) return cut === 0 && trimmed.length > 1 ? "/" : "";
  return homeRelative(trimmed.slice(0, cut), home);
}

function isoSeconds(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

/** The key of a section's "+" row in the keyboard order. */
export function addRowKey(id: NewTabSectionId): string {
  return "add:" + id;
}

/** The key of a section's "See more" in the keyboard order. */
export function moreRowKey(id: NewTabSectionId): string {
  return "more:" + id;
}

/** Every row of every kind, uncapped, each list in its own order: Projects
 *  and Canvases last used first, Favourites in the sidebar's (a missing one
 *  left out), Recent files newest first. */
function newTabRows(input: NewTabInput): Record<NewTabSectionId, NewTabRow[]> {
  const { home } = input;
  // RECENTS: newest use first (a row no clock is known for goes last); the
  // sort is stable, so equal clocks keep the sidebar's order.
  const byUse = [...input.desk].sort((a, b) => (b.at ?? -1) - (a.at ?? -1));
  const projects: NewTabRow[] = byUse
    .filter((d) => d.canvas === null && d.exists)
    .map((d) => ({
      key: "projects:" + d.path,
      name: d.name,
      location: parentLocation(d.path, home),
      href: d.href,
      at: d.at,
      icon: { kind: "app", src: d.iconUrl },
      deskPath: d.path,
    }));
  const canvases: NewTabRow[] = input.canvasesOn
    ? byUse
        .filter((d) => d.canvas !== null)
        .map((d) => ({
          key: "canvases:" + d.path,
          name: d.name,
          location: d.canvas?.envLabel ?? "",
          href: d.href,
          at: d.at,
          icon: { kind: "canvas", src: null, canvas: tabCanvas(d.href) },
          deskPath: d.path,
        }))
    : [];
  const favourites: NewTabRow[] = input.favourites
    .filter((b) => !b.missing)
    .map((b) => ({
      key: "favourites:" + b.id,
      name: b.name,
      location: b.fsPath ? parentLocation(b.fsPath, home) : (b.envLabel ?? ""),
      href: b.url,
      at: null,
      icon: b.icon ? { emoji: b.icon } : { kind: tabKindOf(b.url, null), src: null },
      bookmark: { id: b.id, url: b.url },
    }));
  const recent: NewTabRow[] = input.recents.map((r) => ({
    key: "recent:" + r.fsPath,
    name: r.title || lastSegment(r.fsPath),
    location: parentLocation(r.fsPath, home),
    href: r.url,
    at: isoSeconds(r.openedAt),
    icon: { kind: tabKindOf(r.url, null), src: null },
  }));
  return { projects, canvases, favourites, recent };
}

/** The "+" row a kind is headed by, where it has one. */
const KIND_ADD: Record<NewTabSectionId, { label: string; href: string | null } | null> = {
  projects: { label: "New app", href: null },
  canvases: { label: "Canvas", href: NEW_TAB_CANVASES_PAGE },
  favourites: null,
  recent: null,
};

const KIND_TITLE: Record<NewTabSectionId, string> = {
  projects: "Projects",
  canvases: "Canvases",
  favourites: "Favourites",
  recent: "Recent files",
};

/** One entry of the strip's + menu (NewTabMenu): a kind, and behind it —
 *  its submenu — the kind's "+" row and every row it has. */
export interface NewTabMenuKind {
  id: NewTabSectionId;
  title: string;
  add: { label: string; href: string | null } | null;
  rows: NewTabRow[];
}

/** THE + MENU (owner, 2026-12-01: "on click have a dropdown menu open, which
 *  has canvases, projects, favourites, and recent files"), in the left
 *  sidebar's order (owner, 2026-12-01: "projects should be above canvas"):
 *  Projects, Canvases, Favourites, Recent files. Canvases is left out where the feature is off; the others
 *  always stand — a kind with nothing behind it (no "+" row, no rows) is
 *  drawn dimmed by the menu, so the four keep their places. Nothing is
 *  capped: a submenu scrolls. */
export function newTabMenu(input: NewTabInput): NewTabMenuKind[] {
  const rows = newTabRows(input);
  const order: NewTabSectionId[] = ["projects", "canvases", "favourites", "recent"];
  return order
    .filter((id) => id !== "canvases" || input.canvasesOn)
    .map((id) => ({ id, title: KIND_TITLE[id], add: KIND_ADD[id], rows: rows[id] }));
}

/** A page the + menu names outright: one row, no submenu. */
export interface NewTabMenuPage {
  key: string;
  title: string;
  href: string;
  kind: TabKind;
}

/** THE MENU'S PAGES (owner, 2026-12-01: "let's add home page, AI models
 *  page, community page, settings page in the dropdown"), where the sidebar
 *  has them: Home, Tasks, Bots, AI Models and Community above the kinds.
 *  Settings, at the foot, is the sidebar's own Settings menu
 *  (shell/settings-menu), drawn by the React half. `aiModelsHref` is the
 *  sidebar's own AI Models door (its route module is not this file's to
 *  import); `bots`, whether the app offers Bots here at all — the gate the
 *  rail's Bots door stood behind (the server's bots, or the experts). */
export function newTabMenuPages(aiModelsHref: string, o: { bots: boolean }): NewTabMenuPage[] {
  return [
    { key: "page:home", title: "Home", href: "/home", kind: "home" },
    // The Tasks page, a tab of its own (owner, 2026-12-01; WS-49): the
    // Tasks tab when one stands, else a new one.
    { key: "page:tasks", title: "Tasks", href: "/tasks", kind: "tasks" },
    // …and the Bots page, the same (owner, 2026-12-01; WS-50): its door
    // left the rail for this row.
    ...(o.bots ? [{ key: "page:bots", title: "Bots", href: "/bots", kind: "bots" as const }] : []),
    { key: "page:models", title: "AI Models", href: aiModelsHref, kind: "models" },
    { key: "page:community", title: "Community", href: "/marketplace", kind: "community" },
  ];
}

/** The page's sections, in their fixed order, each holding at most
 *  NEW_TAB_SECTION_MAX rows. Projects is always drawn, and Canvases wherever
 *  the feature is on — each is headed by its "+" row, the door an empty kind
 *  wants; Favourites and Recent files are left out when they have no rows.
 *  A section named in `expanded` (its "See more" was pressed) holds every
 *  row it has, in the same order: Projects and Canvases last used first,
 *  Favourites in the sidebar's. Recent files has no "See more". */
export function newTabSections(input: NewTabInput, expanded: ReadonlySet<NewTabSectionId> = new Set()): NewTabSection[] {
  const { projects, canvases, favourites, recent } = newTabRows(input);
  // What each kind is: its "+" row, and whether the rows past the cap can be
  // asked for (`more`).
  const kinds: {
    id: NewTabSectionId;
    title: string;
    rows: NewTabRow[];
    add: { label: string; href: string | null } | null;
    more: boolean;
    shown: boolean;
  }[] = [
    { id: "projects", title: KIND_TITLE.projects, rows: projects, add: KIND_ADD.projects, more: true, shown: true },
    { id: "canvases", title: KIND_TITLE.canvases, rows: canvases, add: KIND_ADD.canvases, more: true, shown: input.canvasesOn },
    { id: "favourites", title: KIND_TITLE.favourites, rows: favourites, add: null, more: true, shown: favourites.length > 0 },
    { id: "recent", title: KIND_TITLE.recent, rows: recent, add: null, more: false, shown: recent.length > 0 },
  ];
  return kinds
    .filter((k) => k.shown)
    .map((k) => {
      const rows = k.more && expanded.has(k.id) ? k.rows : k.rows.slice(0, NEW_TAB_SECTION_MAX);
      return {
        id: k.id,
        title: k.title,
        add: k.add ? { key: addRowKey(k.id), ...k.add } : null,
        rows,
        more: k.more && rows.length < k.rows.length ? { key: moreRowKey(k.id) } : null,
      };
    });
}

/** THE ONE LIST the arrows walk, in reading order: each section's "+" row
 *  (where it has one), its rows, then its "See more" (where it has one). */
export function newTabOrder(sections: readonly NewTabSection[]): string[] {
  const out: string[] = [];
  for (const s of sections) {
    if (s.add) out.push(s.add.key);
    for (const r of s.rows) out.push(r.key);
    if (s.more) out.push(s.more.key);
  }
  return out;
}

/** One arrow step from `cur` (null: the box) through `order`. Down from the
 *  box is the first item; up from the first is the box (null); down from the
 *  last stays on it. An unknown `cur` (its row went) restarts at the top. */
export function stepNewTab(order: readonly string[], cur: string | null, dir: 1 | -1): string | null {
  if (!order.length) return null;
  const i = cur === null ? -1 : order.indexOf(cur);
  if (i === -1) return dir === 1 ? order[0] : null;
  const next = i + dir;
  if (next < 0) return null;
  return order[Math.min(next, order.length - 1)];
}
