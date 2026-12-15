// A NEW TAB'S PAGE, the pure half (SPEC §56 WS-44, D1516; NewTab.tsx is the
// React half): what the page draws while its box is EMPTY — the sections by
// kind (Apps, Canvases, Favourites, Recent files), each one's "+" row,
// rows and "See more", and the one keyboard order they are walked in. And
// the strip's + menu (NewTabMenu) over the same rows: its shape
// (`newTabMenu`) and its submenus' search (`filterNewTabRows`).
//
// DOM-FREE AT IMPORT, so bun can test it: the caller resolves what needs the
// router or the stores (a bookmark's fs path, a canvas's environment label,
// a row's href) and hands in plain values.

import { tabCanvasName, tabKindOf, type TabKind } from "./workspace-lib";

/** At most this many rows per section; the rest are behind its "See more"
 *  (owner, 2026-11-30: three, as the sidebar lists a kind — was five). */
export const NEW_TAB_SECTION_MAX = 3;

/** A row's glyph: the strip's kind icon (an app's own icon file when it has
 *  one), or a favourite's own emoji. */
/** `canvas`: the canvas a canvas row opens, by name — its initials tile. */
export type NewTabIcon = { kind: TabKind; src: string | null; canvas?: string | null } | { emoji: string };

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
}

/** A canvas page's name for its row's initials tile, else nothing (the
 *  row keeps its kind's glyph). */
function canvasOf(url: string): { canvas?: string } {
  const canvas = tabCanvasName(url);
  return canvas ? { canvas } : {};
}

export type NewTabSectionId = "projects" | "canvases" | "favourites" | "recent";

export const NEW_TAB_APPS_PAGE = "/apps";
export const NEW_TAB_CANVASES_PAGE = "/canvases";

export interface NewTabSection {
  id: NewTabSectionId;
  title: string;
  add: { key: string; label: string; href: string } | null;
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
  /** The app's entry page (canonical path), or null when it has none — a
   *  favourite saved on that page is listed as the app. */
  entry: string | null;
  /** A canvas clone: its environment's label ("Unstable", "Fused prod"). */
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

/** One app or canvas of a kind's WHOLE list, as its own page lists it
 *  (Home's apps row, the Canvases page) — not only the ones on the desk. */
export interface NewTabCatalogItem {
  path: string;
  name: string;
  href: string;
  iconUrl: string | null;
  /** A canvas: its environment's label. Null for an app. */
  canvas: { envLabel: string } | null;
}

/** The + menu's lists past the desk (D1701): a kind's whole list, newest
 *  first, read only while the desk holds none of that kind. Up to
 *  NEW_TAB_MENU_FILL_MAX + 1 items (the one past the cap says "there are
 *  more"); null or missing when not read, or not readable. */
export interface NewTabCatalog {
  apps?: readonly NewTabCatalogItem[] | null;
  canvases?: readonly NewTabCatalogItem[] | null;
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
  /** What the + menu lists when nothing of a kind is recent (D1701). */
  catalog?: NewTabCatalog;
}

/** How many of a kind's whole list the + menu shows when none of it is
 *  recent (D1701): Home's row of apps holds about this many; "See all"
 *  under them opens the kind's page for the rest. */
export const NEW_TAB_MENU_FILL_MAX = 8;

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

/** The app a favourite names: one whose entry page it was saved on, or
 *  whose app page it is. Null for anything else. */
function favouriteApp(b: NewTabFavourite, apps: readonly NewTabDeskItem[]): NewTabDeskItem | null {
  const page = b.url.split(/[?#]/)[0];
  return apps.find((d) => (b.fsPath !== null && d.entry === b.fsPath) || d.href.split(/[?#]/)[0] === page) ?? null;
}

/** Is `name` the name a ★ gives a favourite of `file` by default — the file's
 *  own name, or that name made unique ("index.html-2", bookmarks.ts
 *  `uniqueNameIn`)? */
export function isDefaultFavouriteName(name: string, file: string): boolean {
  if (name === file) return true;
  return name.startsWith(file + "-") && /^\d+$/.test(name.slice(file.length + 1));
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
          icon: { kind: "canvas", src: null, canvas: tabCanvasName(d.href) },
        }))
    : [];
  // A favourite saved on an app's entry page (or its app page) is the app:
  // its glyph is the app's, and so is its name while the favourite still
  // wears the file's default one ("index.html", "index.html-2") — a name the
  // user gave it stays (owner, 2026-12-06).
  const apps = input.desk.filter((d) => d.canvas === null && d.exists);
  const favourites: NewTabRow[] = input.favourites
    .filter((b) => !b.missing)
    .map((b) => {
      const app = favouriteApp(b, apps);
      const file = b.fsPath ? lastSegment(b.fsPath) : null;
      return {
        key: "favourites:" + b.id,
        name: app && file !== null && isDefaultFavouriteName(b.name, file) ? app.name : b.name,
        location: b.fsPath ? parentLocation(b.fsPath, home) : (b.envLabel ?? ""),
        href: b.url,
        at: null,
        icon: b.icon
          ? { emoji: b.icon }
          : app
            ? { kind: "app", src: app.iconUrl }
            : // A favourite canvas wears its initials tile, as its tab and
              // the left rail's row do (owner, 2026-12-08).
              { kind: tabKindOf(b.url, null), src: null, ...canvasOf(b.url) },
        bookmark: { id: b.id, url: b.url },
      };
    });
  // NOTHING OF THE KIND IS RECENT, BUT THERE ARE SOME (D1701): the list is
  // the kind's whole one, newest first and capped — never "No apps yet"
  // over thirty apps.
  const fill = (id: "projects" | "canvases", items: readonly NewTabCatalogItem[] | null | undefined): NewTabRow[] =>
    (items ?? []).slice(0, NEW_TAB_MENU_FILL_MAX).map((c) => ({
      key: id + ":" + c.path,
      name: c.name,
      location: c.canvas ? c.canvas.envLabel : parentLocation(c.path, home),
      href: c.href,
      at: null,
      icon: c.canvas ? { kind: "canvas", src: null, canvas: tabCanvasName(c.href) } : { kind: "app", src: c.iconUrl },
    }));
  if (!projects.length) projects.push(...fill("projects", input.catalog?.apps));
  if (input.canvasesOn && !canvases.length) canvases.push(...fill("canvases", input.catalog?.canvases));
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
const KIND_ADD: Record<NewTabSectionId, { label: string; href: string } | null> = {
  projects: { label: "App", href: NEW_TAB_APPS_PAGE },
  canvases: { label: "Canvas", href: NEW_TAB_CANVASES_PAGE },
  favourites: null,
  recent: null,
};

/** A kind's title, in the + menu and as the page's section heading. The
 *  word "Projects" is gone from both (owner, 2026-12-03: "we remove the word
 *  project"): an app folder is an app. */
const KIND_TITLE: Record<NewTabSectionId, string> = {
  projects: "Apps",
  canvases: "Canvases",
  favourites: "Favourites",
  recent: "Recent files",
};

export interface NewTabMenuAdd {
  key: string;
  label: string;
  href: string;
}

/** One kind of the strip's + menu (NewTabMenu): a row, and behind it — its
 *  submenu — a search field over every row the kind has. */
export interface NewTabMenuKind {
  id: NewTabSectionId;
  title: string;
  /** The submenu's search field's placeholder and name ("Search apps"). */
  search: string;
  rows: NewTabRow[];
}

/** THE + MENU's shape below its Search row. */
export interface NewTabMenuShape {
  /** The "+" rows, right under Search: App, then Canvas where the
   *  feature is on. */
  adds: NewTabMenuAdd[];
  /** The kinds, each a row with a submenu. */
  kinds: NewTabMenuKind[];
}

/** THE + MENU (owner, 2026-12-03: "in the + dropdown in tabbar we keep
 *  search, projects nested menu, canvas nested menu and recent files nested
 *  menu and favourites nested menu, remove all other options"): under Search
 *  (the React half's), the kinds' "+" rows at the top level — "+ App",
 *  "+ Canvas" ("shifted right below search"; no longer inside their
 *  submenus) — then the kinds in his order: Apps, Canvases, Recent files,
 *  Favourites. The pages (Home, Tasks, Bots, AI Models, Community) and
 *  Settings are not in it: they live on the left rail. Canvases (its kind and
 *  its "+" row) is left out where the feature is off; the others always
 *  stand — a kind with no rows is drawn dimmed by the menu, so the kinds keep
 *  their places. Nothing is capped: a submenu scrolls, and its search field
 *  (`filterNewTabRows`) narrows it. */
export function newTabMenu(input: NewTabInput): NewTabMenuShape {
  const rows = newTabRows(input);
  const order: NewTabSectionId[] = ["projects", "canvases", "recent", "favourites"];
  const on = (id: NewTabSectionId) => id !== "canvases" || input.canvasesOn;
  const adds: NewTabMenuAdd[] = [];
  for (const id of order) {
    const add = KIND_ADD[id];
    if (add && on(id)) adds.push({ key: addRowKey(id), ...add });
  }
  return {
    adds,
    kinds: order.filter(on).map((id) => ({
      id,
      title: KIND_TITLE[id],
      search: "Search " + KIND_TITLE[id].toLowerCase(),
      rows: rows[id],
    })),
  };
}

/** THE + MENU WITH THE TASK RAIL ON THE LEFT BAR (D1621): the lists behind
 *  its rows, each in its own order. */
export interface NewTabNestMenu {
  /** Recent canvases, last used first — or, none being recent, the
   *  account's newest (D1701); null where the feature is off (no Canvases
   *  row at all). */
  canvases: NewTabRow[] | null;
  /** Recent apps, last used first — or, none being recent, the newest of
   *  every app (D1701). */
  apps: NewTabRow[];
  /** A list that is the kind's whole one cut at NEW_TAB_MENU_FILL_MAX ends
   *  in "See all", the kind's page (D1701). */
  seeAll: { apps: boolean; canvases: boolean };
  /** The favourites, in the sidebar's order — one saved on an app's page
   *  wears the app's name and glyph (`newTabRows`). */
  favourites: NewTabRow[];
}

/** THE + MENU, NESTED (D1621; Akshil, 2026-12-11: "second item tasks …
 *  third item if canvas, nested dropdown, + canvas then a separator and
 *  recent canvases … fourth item local apps … fifth item file, first item
 *  Home, and below favourites list"): the rows the Canvases, Local apps and
 *  Files lists hold. The Tasks list is the rail's own (rail-menu-tasks). */
export function newTabNestMenu(input: NewTabInput): NewTabNestMenu {
  const rows = newTabRows(input);
  const desk = (canvas: boolean) => input.desk.some((d) => (d.canvas !== null) === canvas && (canvas || d.exists));
  const cut = (items: readonly NewTabCatalogItem[] | null | undefined) => (items?.length ?? 0) > NEW_TAB_MENU_FILL_MAX;
  return {
    canvases: input.canvasesOn ? rows.canvases : null,
    apps: rows.projects,
    favourites: rows.favourites,
    seeAll: {
      apps: !desk(false) && cut(input.catalog?.apps),
      canvases: input.canvasesOn && !desk(true) && cut(input.catalog?.canvases),
    },
  };
}

/** What a list of the + menu says with no rows (D1701): that the kind has
 *  none only when that is known — the desk holds none of it AND its whole
 *  list was read empty. While that list is being read, "Loading…"; when it
 *  could not be read, so; signed out of the workbench, how to see them. */
export type NewTabCatalogState = "loading" | "failed" | "signed-out" | "read";

export function newTabEmptyText(kind: "apps" | "canvases", state: NewTabCatalogState): string {
  switch (state) {
    case "loading":
      return "Loading…";
    case "failed":
      return kind === "apps" ? "Couldn't load apps" : "Couldn't load canvases";
    case "signed-out":
      return "Sign in to see your canvases";
    case "read":
      return kind === "apps" ? "No apps yet" : "No canvases yet";
  }
}

/** A submenu's search (NewTabMenu): the rows whose name — or place, the dim
 *  text after it (a folder, a canvas's environment) — holds `query`, case
 *  aside, in the list's own order. A blank query (spaces only) keeps every
 *  row. */
export function filterNewTabRows(rows: readonly NewTabRow[], query: string): NewTabRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...rows];
  return rows.filter((r) => r.name.toLowerCase().includes(q) || r.location.toLowerCase().includes(q));
}

/** The page's sections, in their fixed order, each holding at most
 *  NEW_TAB_SECTION_MAX rows. Apps is always drawn, and Canvases wherever
 *  the feature is on — each is headed by its "+" row, the door an empty kind
 *  wants; Favourites and Recent files are left out when they have no rows.
 *  A section named in `expanded` (its "See more" was pressed) holds every
 *  row it has, in the same order: Apps and Canvases last used first,
 *  Favourites in the sidebar's. Recent files has no "See more". */
export function newTabSections(input: NewTabInput, expanded: ReadonlySet<NewTabSectionId> = new Set()): NewTabSection[] {
  const { projects, canvases, favourites, recent } = newTabRows(input);
  // What each kind is: its "+" row, and whether the rows past the cap can be
  // asked for (`more`).
  const kinds: {
    id: NewTabSectionId;
    title: string;
    rows: NewTabRow[];
    add: { label: string; href: string } | null;
    more: boolean;
    shown: boolean;
  }[] = [
    { id: "projects", title: KIND_TITLE.projects, rows: projects, add: { label: "New app", href: NEW_TAB_APPS_PAGE }, more: true, shown: true },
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
