import { describe, expect, test } from "bun:test";
import {
  NEW_TAB_MENU_FILL_MAX,
  NEW_TAB_SECTION_MAX,
  addRowKey,
  filterNewTabRows,
  homeRelative,
  moreRowKey,
  newTabEmptyText,
  newTabNestMenu,
  newTabMenu,
  newTabOrder,
  isDefaultFavouriteName,
  newTabSections,
  parentLocation,
  stepNewTab,
  type NewTabCatalogItem,
  type NewTabDeskItem,
  type NewTabFavourite,
  type NewTabInput,
} from "./newtab-lib";

const HOME = "/Users/me";

function desk(name: string, o: Partial<NewTabDeskItem> = {}): NewTabDeskItem {
  return {
    path: `${HOME}/Fused/app/${name}`,
    name,
    href: `/apps/Users/me/Fused/app/${name}`,
    iconUrl: null,
    at: 100,
    exists: true,
    entry: `${HOME}/Fused/app/${name}/index.html`,
    canvas: null,
    ...o,
  };
}

function fav(id: string, o: Partial<NewTabFavourite> = {}): NewTabFavourite {
  return { id, name: "f" + id, url: "/explorer/view/Users/me/f" + id, fsPath: HOME + "/f" + id, envLabel: null, missing: false, ...o };
}

function input(o: Partial<NewTabInput> = {}): NewTabInput {
  return { home: HOME, canvasesOn: true, desk: [], favourites: [], recents: [], ...o };
}

describe("locations", () => {
  test("the home folder is spelled ~, a sibling of it is not", () => {
    expect(homeRelative(HOME, HOME)).toBe("~");
    expect(homeRelative(HOME + "/Desktop", HOME)).toBe("~/Desktop");
    expect(homeRelative("/Users/meow/x", HOME)).toBe("/Users/meow/x");
  });
  test("a row's location is the folder it sits in", () => {
    expect(parentLocation(HOME + "/Fused/app/a", HOME)).toBe("~/Fused/app");
    expect(parentLocation(HOME + "/Desktop/", HOME)).toBe("~");
    expect(parentLocation("/private/tmp/x.md", HOME)).toBe("/private/tmp");
    expect(parentLocation("/Users", HOME)).toBe("/");
    expect(parentLocation("/", HOME)).toBe("");
  });
});

describe("newTabSections", () => {
  test("fixed order; Projects and Canvases always stand, Favourites and Recent files only with rows", () => {
    expect(newTabSections(input()).map((x) => x.id)).toEqual(["projects", "canvases"]);
    const s = newTabSections(
      input({
        desk: [desk("a"), desk("c1", { canvas: { envLabel: "Unstable" } })],
        recents: [{ url: "/explorer/view/Users/me/n.md", fsPath: HOME + "/n.md", openedAt: "2026-11-30T09:00:00Z" }],
      }),
    );
    expect(s.map((x) => x.id)).toEqual(["projects", "canvases", "recent"]);
    expect(s.map((x) => x.title)).toEqual(["Apps", "Canvases", "Recent files"]);
  });

  test("a Git view's row wears Git, a folder's the folder (D1551)", () => {
    const s = newTabSections(
      input({
        favourites: [fav("1", { url: "/explorer/view/Users/me/repo?_mode=git" }), fav("2", { url: "/explorer/view/Users/me/repo" })],
        recents: [{ url: "/explorer/view/Users/me/repo/n.md?_mode=git", fsPath: HOME + "/repo/n.md", openedAt: "x" }],
      }),
    );
    const icons = s.flatMap((x) => x.rows.map((r) => r.icon));
    expect(icons).toEqual([
      { kind: "git", src: null },
      { kind: "folder", src: null },
      { kind: "git", src: null },
    ]);
  });

  test("the + rows: New app is the Apps page, Canvas the catalog; the other kinds have none", () => {
    const s = newTabSections(input({ favourites: [fav("1")], recents: [{ url: "/explorer/view/Users/me/n.md", fsPath: HOME + "/n.md", openedAt: "x" }] }));
    expect(s.map((x) => x.add)).toEqual([
      { key: addRowKey("projects"), label: "New app", href: "/apps" },
      { key: addRowKey("canvases"), label: "Canvas", href: "/canvases" },
      null,
      null,
    ]);
  });

  test("the desk splits on canvas, keeps the sidebar's order, and caps at three", () => {
    const names = ["a", "b", "c", "d", "e", "f", "g"];
    const [projects] = newTabSections(input({ desk: names.map((n) => desk(n)) }));
    expect(NEW_TAB_SECTION_MAX).toBe(3);
    expect(projects.rows.map((r) => r.name)).toEqual(["a", "b", "c"]);
    expect(projects.rows[0]).toMatchObject({ location: "~/Fused/app", at: 100, icon: { kind: "app", src: null } });
  });

  test("See more: only past the cap, on Projects, Canvases and Favourites; Recent files never", () => {
    const four = ["a", "b", "c", "d"];
    const recents = four.map((n) => ({ url: "/explorer/view/Users/me/" + n, fsPath: HOME + "/" + n, openedAt: "2026-11-30T00:00:00Z" }));
    const full = newTabSections(
      input({ desk: [...four.map((n) => desk(n)), ...four.map((n) => desk("c" + n, { canvas: { envLabel: "Unstable" } }))], recents }),
    );
    expect(full.map((x) => x.more)).toEqual([{ key: moreRowKey("projects") }, { key: moreRowKey("canvases") }, null]);
    expect(full[2].rows).toHaveLength(3);
    const three = newTabSections(input({ desk: ["a", "b", "c"].map((n) => desk(n)) }));
    expect(three.map((x) => x.more)).toEqual([null, null]);
  });

  test("See more pressed: the whole kind in place, in the same order, and See more is gone", () => {
    const favourites = ["1", "2", "3", "4", "5"].map((id) => fav(id));
    const closed = newTabSections(input({ favourites })).find((x) => x.id === "favourites")!;
    expect(closed.rows.map((r) => r.name)).toEqual(["f1", "f2", "f3"]);
    expect(closed.more).toEqual({ key: moreRowKey("favourites") });
    const open = newTabSections(input({ favourites }), new Set(["favourites"])).find((x) => x.id === "favourites")!;
    expect(open.rows.map((r) => r.name)).toEqual(["f1", "f2", "f3", "f4", "f5"]);
    expect(open.more).toBeNull();
    // Projects and Canvases: every one, still last used first; each kind opens on its own.
    const mixed = [
      ...[1, 5, 3, 4, 2].map((at) => desk("p" + at, { at })),
      ...[2, 4, 1, 3].map((at) => desk("c" + at, { at, canvas: { envLabel: "Unstable" } })),
    ];
    const both = newTabSections(input({ desk: mixed }), new Set(["projects"]));
    expect(both[0].rows.map((r) => r.name)).toEqual(["p5", "p4", "p3", "p2", "p1"]);
    expect(both[0].more).toBeNull();
    expect(both[1].rows.map((r) => r.name)).toEqual(["c4", "c3", "c2"]);
    expect(both[1].more).toEqual({ key: moreRowKey("canvases") });
    // Recent files has no See more to press: it keeps its cap whatever is asked.
    const recents = ["a", "b", "c", "d"].map((n) => ({ url: "/explorer/view/Users/me/" + n, fsPath: HOME + "/" + n, openedAt: "x" }));
    expect(newTabSections(input({ recents }), new Set(["recent"])).find((x) => x.id === "recent")!.rows).toHaveLength(3);
  });

  test("a project whose folder is gone is not offered; a canvas row is", () => {
    const s = newTabSections(
      input({ desk: [desk("gone", { exists: false }), desk("c", { exists: false, canvas: { envLabel: "Fused prod" } })] }),
    );
    expect(s.map((x) => [x.id, x.rows.length])).toEqual([
      ["projects", 0],
      ["canvases", 1],
    ]);
    expect(s[1].rows[0]).toMatchObject({ name: "c", location: "Fused prod", icon: { kind: "canvas" } });
  });

  test("canvases off: no Canvases section, and its rows do not fall into Projects", () => {
    const s = newTabSections(input({ canvasesOn: false, desk: [desk("a"), desk("c", { canvas: { envLabel: "Unstable" } })] }));
    expect(s.map((x) => x.id)).toEqual(["projects"]);
    expect(s[0].rows.map((r) => r.name)).toEqual(["a"]);
  });

  test("favourites: sidebar order, no time, own emoji else the kind icon (a canvas its initials tile), missing ones left out", () => {
    const [, , fav] = newTabSections(
      input({
        favourites: [
          { id: "1", name: "Desktop", url: "/explorer/view/Users/me/Desktop", icon: "🖥️", fsPath: HOME + "/Desktop", envLabel: null, missing: false },
          { id: "2", name: "gone", url: "/explorer/view/Users/me/gone", fsPath: HOME + "/gone", envLabel: null, missing: true },
          { id: "3", name: "Map", url: "/canvases/prod/map", fsPath: null, envLabel: "Fused prod", missing: false },
          { id: "4", name: "notes", url: "/explorer/view/Users/me/a/notes.md?x=1", fsPath: HOME + "/a/notes.md", envLabel: null, missing: false },
        ],
      }),
    );
    expect(fav.id).toBe("favourites");
    expect(fav.rows.map((r) => [r.name, r.location, r.at])).toEqual([
      ["Desktop", "~", null],
      ["Map", "Fused prod", null],
      ["notes", "~/a", null],
    ]);
    expect(fav.rows.map((r) => r.icon)).toEqual([{ emoji: "🖥️" }, { kind: "canvas", src: null, canvas: "map" }, { kind: "file", src: null }]);
    expect(fav.rows[0].bookmark).toEqual({ id: "1", url: "/explorer/view/Users/me/Desktop" });
  });

  test("favourites: an app's entry page or app page is the app — its icon, its name over a default one", () => {
    const entry = HOME + "/Fused/app/reel/index.html";
    const reel = desk("reel", { iconUrl: "/icon/reel.svg" });
    const rows = (favourites: NewTabFavourite[]) => newTabSections(input({ desk: [reel], favourites }))[2].rows.map((r) => [r.name, r.icon]);
    const appIcon = { kind: "app" as const, src: "/icon/reel.svg" };
    expect(
      rows([
        { id: "1", name: "index.html-2", url: "/explorer/view" + entry, fsPath: entry, envLabel: null, missing: false },
        { id: "2", name: "My reel", url: "/explorer/view" + entry + "?x=1", fsPath: entry, envLabel: null, missing: false },
        { id: "3", name: "index.html", url: "/explorer/view" + entry, icon: "🎬", fsPath: entry, envLabel: null, missing: false },
      ]),
    ).toEqual([
      ["reel", appIcon],
      ["My reel", appIcon],
      ["reel", { emoji: "🎬" }],
    ]);
    expect(
      rows([
        { id: "4", name: "My app", url: "/apps/Users/me/Fused/app/reel?tab=tasks", fsPath: null, envLabel: null, missing: false },
        { id: "5", name: "index.html", url: "/explorer/view/Users/me/x/index.html", fsPath: HOME + "/x/index.html", envLabel: null, missing: false },
      ]),
    ).toEqual([
      ["My app", appIcon],
      ["index.html", { kind: "file", src: null }],
    ]);
  });

  test("a favourite's default name is the file's own, or it made unique", () => {
    expect(isDefaultFavouriteName("index.html", "index.html")).toBe(true);
    expect(isDefaultFavouriteName("index.html-12", "index.html")).toBe(true);
    expect(isDefaultFavouriteName("index.html-x", "index.html")).toBe(false);
    expect(isDefaultFavouriteName("index.html-", "index.html")).toBe(false);
    expect(isDefaultFavouriteName("Reel", "index.html")).toBe(false);
  });

  test("recent files: newest first as given, title over file name, time from the open", () => {
    const [, , rec] = newTabSections(
      input({
        recents: [
          { url: "/explorer/view/Users/me/p/a.html", fsPath: HOME + "/p/a.html", title: "Params a", openedAt: "2026-11-30T00:00:00Z" },
          { url: "/explorer/view/Users/me/b.txt", fsPath: HOME + "/b.txt", openedAt: "not a time" },
        ],
      }),
    );
    expect(rec.id).toBe("recent");
    expect(rec.rows.map((r) => [r.name, r.location, r.at])).toEqual([
      ["Params a", "~/p", Date.parse("2026-11-30T00:00:00Z") / 1000],
      ["b.txt", "~", null],
    ]);
  });

  test("row keys are unique across sections", () => {
    const p = HOME + "/Fused/app/a";
    const s = newTabSections(
      input({
        desk: [desk("a")],
        favourites: [{ id: "x", name: "a", url: "/explorer/view" + p, fsPath: p, envLabel: null, missing: false }],
        recents: [{ url: "/explorer/view" + p, fsPath: p, openedAt: "2026-11-30T00:00:00Z" }],
      }),
    );
    const keys = s.flatMap((x) => x.rows.map((r) => r.key));
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("the keyboard order", () => {
  const sections = newTabSections(
    input({
      desk: [desk("a"), ...["c1", "c2", "c3", "c4"].map((n) => desk(n, { canvas: { envLabel: "Unstable" } }))],
      recents: [{ url: "/explorer/view/Users/me/n.md", fsPath: HOME + "/n.md", openedAt: "2026-11-30T00:00:00Z" }],
    }),
  );
  const order = newTabOrder(sections);
  const first = addRowKey("projects");

  test("each section's + row, its rows, then its See more, in reading order", () => {
    expect(order).toEqual([
      first,
      "projects:" + HOME + "/Fused/app/a",
      addRowKey("canvases"),
      "canvases:" + HOME + "/Fused/app/c1",
      "canvases:" + HOME + "/Fused/app/c2",
      "canvases:" + HOME + "/Fused/app/c3",
      moreRowKey("canvases"),
      "recent:" + HOME + "/n.md",
    ]);
  });

  test("down from the box is the first item; up from the first is the box; the last holds", () => {
    expect(stepNewTab(order, null, 1)).toBe(first);
    expect(stepNewTab(order, null, -1)).toBeNull();
    expect(stepNewTab(order, first, -1)).toBeNull();
    expect(stepNewTab(order, first, 1)).toBe(order[1]);
    expect(stepNewTab(order, order[order.length - 1], 1)).toBe(order[order.length - 1]);
    expect(stepNewTab(order, "gone", 1)).toBe(first);
    expect(stepNewTab([], null, 1)).toBeNull();
  });
});

describe("projects and canvases are recents", () => {
  test("newest use first, whatever order the desk came in; an unknown clock goes last", () => {
    const s = newTabSections(
      input({
        desk: [
          desk("old", { at: 10 }),
          desk("never", { at: null }),
          desk("new", { at: 30 }),
          desk("c-old", { at: 5, canvas: { envLabel: "Unstable" } }),
          desk("c-new", { at: 50, canvas: { envLabel: "Fused prod" } }),
        ],
      }),
    );
    const names = (id: string) => s.find((x) => x.id === id)!.rows.map((r) => r.name);
    expect(names("projects")).toEqual(["new", "old", "never"]);
    expect(names("canvases")).toEqual(["c-new", "c-old"]);
  });
  test("equal clocks keep the desk's own order", () => {
    const s = newTabSections(input({ desk: [desk("a", { at: 7 }), desk("b", { at: 7 })] }));
    expect(s[0].rows.map((r) => r.name)).toEqual(["a", "b"]);
  });
});

describe("the + menu", () => {
  const rec = (n: number) => ({
    url: `/explorer/view/Users/me/r${n}.md`,
    fsPath: `${HOME}/r${n}.md`,
    openedAt: new Date(1_700_000_000_000 - n * 1000).toISOString(),
  });

  test("the kinds in the owner's order — Apps, Canvases, Recent files, Favourites — each with every row it has", () => {
    const { kinds } = newTabMenu(
      input({
        desk: [desk("old", { at: 1 }), desk("new", { at: 9 }), desk("cv", { canvas: { envLabel: "Unstable" } })],
        favourites: [fav("1"), fav("2", { missing: true })],
        recents: [1, 2, 3, 4, 5].map(rec),
      }),
    );
    expect(kinds.map((k) => k.id)).toEqual(["projects", "canvases", "recent", "favourites"]);
    expect(kinds.map((k) => k.title)).toEqual(["Apps", "Canvases", "Recent files", "Favourites"]);
    expect(kinds.map((k) => k.search)).toEqual(["Search apps", "Search canvases", "Search recent files", "Search favourites"]);
    // Apps last used first; a missing favourite left out; recents uncapped.
    expect(kinds[0].rows.map((r) => r.name)).toEqual(["new", "old"]);
    expect(kinds[1].rows.map((r) => r.location)).toEqual(["Unstable"]);
    expect(kinds[2].rows.length).toBe(5);
    expect(kinds[2].rows.length).toBeGreaterThan(NEW_TAB_SECTION_MAX);
    expect(kinds[3].rows.map((r) => r.name)).toEqual(["f1"]);
  });

  test("the + rows stand at the top level — App (the Apps page), then Canvas (the catalog) — and in no kind", () => {
    const menu = newTabMenu(input());
    expect(menu.adds).toEqual([
      { key: addRowKey("projects"), label: "App", href: "/apps" },
      { key: addRowKey("canvases"), label: "Canvas", href: "/canvases" },
    ]);
    for (const k of menu.kinds) expect(Object.keys(k).sort()).toEqual(["id", "rows", "search", "title"]);
  });

  test("canvases off: no + Canvas row and no Canvases kind; an empty kind keeps its place", () => {
    const off = newTabMenu(input({ canvasesOn: false }));
    expect(off.adds.map((a) => a.label)).toEqual(["App"]);
    expect(off.kinds.map((k) => [k.id, k.rows.length])).toEqual([
      ["projects", 0],
      ["recent", 0],
      ["favourites", 0],
    ]);
  });

  test("nested (D1621): recent canvases, recent apps and the favourites — canvases null where the feature is off", () => {
    const i = input({
      desk: [desk("old", { at: 1 }), desk("new", { at: 9 }), desk("cv", { at: 3, canvas: { envLabel: "Unstable" } })],
      favourites: [fav("1"), fav("2", { missing: true })],
      recents: [rec(1)],
    });
    const nest = newTabNestMenu(i);
    expect(nest.apps.map((r) => r.name)).toEqual(["new", "old"]);
    expect(nest.canvases?.map((r) => r.name)).toEqual(["cv"]);
    expect(nest.favourites.map((r) => r.name)).toEqual(["f1"]);
    expect(newTabNestMenu({ ...i, canvasesOn: false }).canvases).toBeNull();
  });

  const app = (n: number): NewTabCatalogItem => ({
    path: `${HOME}/Fused/demos/app${n}`,
    name: "app" + n,
    href: `/explorer/view/Users/me/Fused/demos/app${n}/index.html`,
    iconUrl: n === 1 ? "/api/fs/raw?path=icon.svg" : null,
    canvas: null,
  });
  const cv = (n: number): NewTabCatalogItem => ({
    path: "unstable/cv" + n,
    name: "cv" + n,
    href: "/canvases/unstable/cv" + n,
    iconUrl: null,
    canvas: { envLabel: "Unstable" },
  });

  test("nested, nothing recent but some exist (D1701): the newest of each kind, capped, then See all", () => {
    const many = Array.from({ length: NEW_TAB_MENU_FILL_MAX + 1 }, (_, i) => app(i + 1));
    const nest = newTabNestMenu(input({ catalog: { apps: many, canvases: [cv(1), cv(2)] } }));
    expect(nest.apps.map((r) => r.name)).toEqual(many.slice(0, NEW_TAB_MENU_FILL_MAX).map((a) => a.name));
    expect(nest.apps[0]).toMatchObject({
      key: "projects:" + many[0].path,
      location: "~/Fused/demos",
      href: many[0].href,
      icon: { kind: "app", src: "/api/fs/raw?path=icon.svg" },
    });
    expect(nest.canvases?.map((r) => [r.name, r.location])).toEqual([
      ["cv1", "Unstable"],
      ["cv2", "Unstable"],
    ]);
    expect(nest.canvases?.[0].icon).toEqual({ kind: "canvas", src: null, canvas: "cv1" });
    // Eight of nine apps: the rest are behind See all; both canvases shown: none.
    expect(nest.seeAll).toEqual({ apps: true, canvases: false });
    // Exactly the cap: nothing more to see.
    expect(newTabNestMenu(input({ catalog: { apps: many.slice(0, NEW_TAB_MENU_FILL_MAX) } })).seeAll.apps).toBe(false);
  });

  test("nested (D1701): a recent app or canvas keeps its kind's list the recent ones, without See all", () => {
    const many = Array.from({ length: NEW_TAB_MENU_FILL_MAX + 1 }, (_, i) => app(i + 1));
    const i = input({
      desk: [desk("mine"), desk("c", { canvas: { envLabel: "Unstable" } })],
      catalog: { apps: many, canvases: [cv(1)] },
    });
    const nest = newTabNestMenu(i);
    expect(nest.apps.map((r) => r.name)).toEqual(["mine"]);
    expect(nest.canvases?.map((r) => r.name)).toEqual(["c"]);
    expect(nest.seeAll).toEqual({ apps: false, canvases: false });
    // A desk app whose folder is gone is no recent app: the list fills.
    expect(newTabNestMenu({ ...i, desk: [desk("gone", { exists: false })] }).apps.map((r) => r.name)).toEqual(
      many.slice(0, NEW_TAB_MENU_FILL_MAX).map((a) => a.name),
    );
    // Canvases off: none listed, whatever the catalog holds.
    const off = newTabNestMenu(input({ canvasesOn: false, catalog: { canvases: [cv(1), cv(2)] } }));
    expect(off.canvases).toBeNull();
    expect(off.seeAll.canvases).toBe(false);
  });

  test("an empty list says it has none only when that is known (D1701)", () => {
    expect(newTabEmptyText("apps", "read")).toBe("No apps yet");
    expect(newTabEmptyText("canvases", "read")).toBe("No canvases yet");
    expect(newTabEmptyText("apps", "loading")).toBe("Loading…");
    expect(newTabEmptyText("canvases", "failed")).toBe("Couldn't load canvases");
    expect(newTabEmptyText("canvases", "signed-out")).toBe("Sign in to see your canvases");
  });

  test("flat menu (D1701): the Apps kind is not dimmed over a catalog of apps", () => {
    const { kinds } = newTabMenu(input({ catalog: { apps: [app(1), app(2)] } }));
    expect(kinds.find((k) => k.id === "projects")?.rows.map((r) => r.name)).toEqual(["app1", "app2"]);
  });

  test("no pages and no Settings: only the + rows and the four kinds", () => {
    const menu = newTabMenu(input());
    const names = [...menu.adds.map((a) => a.label), ...menu.kinds.map((k) => k.title)];
    expect(names).toEqual(["App", "Canvas", "Apps", "Canvases", "Recent files", "Favourites"]);
    for (const gone of ["Home", "Tasks", "Bots", "AI Models", "Community", "Settings", "Projects"]) expect(names).not.toContain(gone);
  });
});

describe("a submenu's search", () => {
  const { kinds } = newTabMenu(
    input({
      desk: [
        desk("Weather Map", { at: 3 }),
        desk("notes", { at: 2, path: "/Volumes/Work/notes" }),
        desk("Sales", { at: 1, canvas: { envLabel: "Fused prod" } }),
      ],
    }),
  );
  const [apps, canvases] = kinds;

  test("an empty or blank query keeps every row, in order (a copy, not the list)", () => {
    expect(filterNewTabRows(apps.rows, "").map((r) => r.name)).toEqual(["Weather Map", "notes"]);
    expect(filterNewTabRows(apps.rows, "   ").map((r) => r.name)).toEqual(["Weather Map", "notes"]);
    expect(filterNewTabRows(apps.rows, "")).not.toBe(apps.rows);
  });

  test("a substring of the name, case aside, the query trimmed", () => {
    expect(filterNewTabRows(apps.rows, "MAP").map((r) => r.name)).toEqual(["Weather Map"]);
    expect(filterNewTabRows(apps.rows, " ther m ").map((r) => r.name)).toEqual(["Weather Map"]);
  });

  test("…or of the place after it: a folder, a canvas's environment", () => {
    expect(filterNewTabRows(apps.rows, "volumes/work").map((r) => r.name)).toEqual(["notes"]);
    expect(filterNewTabRows(apps.rows, "~/fused").map((r) => r.name)).toEqual(["Weather Map"]);
    expect(filterNewTabRows(canvases.rows, "prod").map((r) => r.name)).toEqual(["Sales"]);
  });

  test("nothing matching: an empty list (the menu draws No matches)", () => {
    expect(filterNewTabRows(apps.rows, "zzz")).toEqual([]);
    expect(filterNewTabRows([], "a")).toEqual([]);
  });
});
