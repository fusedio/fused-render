import { describe, expect, test } from "bun:test";
import {
  NEW_TAB_SECTION_MAX,
  allLinkKey,
  homeRelative,
  newTabOrder,
  newTabSections,
  parentLocation,
  stepNewTab,
  type NewTabDeskItem,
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
    canvas: null,
    ...o,
  };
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
  test("fixed order; a section with nothing to show is not drawn", () => {
    expect(newTabSections(input())).toEqual([]);
    const s = newTabSections(
      input({
        desk: [desk("a"), desk("c1", { canvas: { envLabel: "Unstable" } })],
        recents: [{ url: "/explorer/view/Users/me/n.md", fsPath: HOME + "/n.md", openedAt: "2026-11-30T09:00:00Z" }],
      }),
    );
    expect(s.map((x) => x.id)).toEqual(["projects", "canvases", "recent"]);
    expect(s.map((x) => x.title)).toEqual(["Projects", "Canvases", "Recent files"]);
  });

  test("the desk splits on canvas, keeps the sidebar's order, and caps at five", () => {
    const names = ["a", "b", "c", "d", "e", "f", "g"];
    const [projects] = newTabSections(input({ desk: names.map((n) => desk(n)) }));
    expect(projects.rows).toHaveLength(NEW_TAB_SECTION_MAX);
    expect(projects.rows.map((r) => r.name)).toEqual(["a", "b", "c", "d", "e"]);
    expect(projects.rows[0]).toMatchObject({ location: "~/Fused/app", at: 100, icon: { kind: "app", src: null } });
  });

  test("a project whose folder is gone is not offered; a canvas row is", () => {
    const s = newTabSections(
      input({ desk: [desk("gone", { exists: false }), desk("c", { exists: false, canvas: { envLabel: "Fused hosted" } })] }),
    );
    expect(s.map((x) => x.id)).toEqual(["canvases"]);
    expect(s[0].rows[0]).toMatchObject({ name: "c", location: "Fused hosted", icon: { kind: "canvas" } });
    expect(s[0].all).toBe("/canvases");
  });

  test("canvases off: no Canvases section, and its rows do not fall into Projects", () => {
    const s = newTabSections(input({ canvasesOn: false, desk: [desk("a"), desk("c", { canvas: { envLabel: "Unstable" } })] }));
    expect(s.map((x) => x.id)).toEqual(["projects"]);
    expect(s[0].rows.map((r) => r.name)).toEqual(["a"]);
  });

  test("favourites: sidebar order, no time, own emoji else the kind icon, missing ones left out", () => {
    const [fav] = newTabSections(
      input({
        favourites: [
          { id: "1", name: "Desktop", url: "/explorer/view/Users/me/Desktop", icon: "🖥️", fsPath: HOME + "/Desktop", envLabel: null, missing: false },
          { id: "2", name: "gone", url: "/explorer/view/Users/me/gone", fsPath: HOME + "/gone", envLabel: null, missing: true },
          { id: "3", name: "Map", url: "/canvases/prod/map", fsPath: null, envLabel: "Fused hosted", missing: false },
          { id: "4", name: "notes", url: "/explorer/view/Users/me/a/notes.md?x=1", fsPath: HOME + "/a/notes.md", envLabel: null, missing: false },
        ],
      }),
    );
    expect(fav.id).toBe("favourites");
    expect(fav.all).toBeNull();
    expect(fav.rows.map((r) => [r.name, r.location, r.at])).toEqual([
      ["Desktop", "~", null],
      ["Map", "Fused hosted", null],
      ["notes", "~/a", null],
    ]);
    expect(fav.rows.map((r) => r.icon)).toEqual([{ emoji: "🖥️" }, { kind: "canvas", src: null }, { kind: "file", src: null }]);
    expect(fav.rows[0].bookmark).toEqual({ id: "1", url: "/explorer/view/Users/me/Desktop" });
  });

  test("recent files: newest first as given, title over file name, time from the open", () => {
    const [rec] = newTabSections(
      input({
        recents: [
          { url: "/explorer/view/Users/me/p/a.html", fsPath: HOME + "/p/a.html", title: "Params a", openedAt: "2026-11-30T00:00:00Z" },
          { url: "/explorer/view/Users/me/b.txt", fsPath: HOME + "/b.txt", openedAt: "not a time" },
        ],
      }),
    );
    expect(rec.all).toBe("/explorer?tab=recents");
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
      desk: [desk("a"), desk("c", { canvas: { envLabel: "Unstable" } })],
      recents: [{ url: "/explorer/view/Users/me/n.md", fsPath: HOME + "/n.md", openedAt: "2026-11-30T00:00:00Z" }],
    }),
  );
  const order = newTabOrder(["link:home", "link:claude"], sections);

  test("links, then each section's All (where it has one) and rows, in reading order", () => {
    expect(order).toEqual([
      "link:home",
      "link:claude",
      "projects:" + HOME + "/Fused/app/a",
      allLinkKey("canvases"),
      "canvases:" + HOME + "/Fused/app/c",
      allLinkKey("recent"),
      "recent:" + HOME + "/n.md",
    ]);
  });

  test("down from the box is the first item; up from the first is the box; the last holds", () => {
    expect(stepNewTab(order, null, 1)).toBe("link:home");
    expect(stepNewTab(order, null, -1)).toBeNull();
    expect(stepNewTab(order, "link:home", -1)).toBeNull();
    expect(stepNewTab(order, "link:home", 1)).toBe("link:claude");
    expect(stepNewTab(order, order[order.length - 1], 1)).toBe(order[order.length - 1]);
    expect(stepNewTab(order, "gone", 1)).toBe("link:home");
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
          desk("c-new", { at: 50, canvas: { envLabel: "Fused hosted" } }),
        ],
      }),
    );
    const names = (id: string) => s.find((x) => x.id === id)!.rows.map((r) => r.name);
    expect(names("projects")).toEqual(["new", "old", "never"]);
    expect(names("canvases")).toEqual(["c-new", "c-old"]);
  });
  test("equal clocks keep the desk's own order, and a row names its folder for the desk's stamp", () => {
    const s = newTabSections(input({ desk: [desk("a", { at: 7 }), desk("b", { at: 7 })] }));
    expect(s[0].rows.map((r) => r.name)).toEqual(["a", "b"]);
    expect(s[0].rows[0].deskPath).toBe(`${HOME}/Fused/app/a`);
  });
});
