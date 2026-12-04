// The bookmark list's order and what it refuses (bookmarks.ts; owner,
// 2026-12-04): no pinned bookmarks any more — an old payload's pins read as
// ordinary bookmarks, in place, and are never written back; a new bookmark
// opens the list, above folders too; Home cannot be bookmarked.
//
// A fetch stub, not `mock.module("@platform/lib/api")` — a module mock is
// process-wide in bun and breaks unrelated suites (FilesHome.render.test.tsx
// has the full story). GET /api/bookmarks serves `server`; PUT replaces it.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  addBookmark,
  hydrateBookmarks,
  isHomeBookmarkUrl,
  loadBookmarks,
  moveItem,
  refreshBookmarks,
  takeLastAddedBookmarkId,
  type BookmarkItem,
} from "@platform/lib/bookmarks";

let server: unknown[] = [];
let puts = 0;
const realFetch = globalThis.fetch;

function fakeFetch(url: string | URL, init?: RequestInit): Promise<Response> {
  if (String(url) !== "/api/bookmarks") throw new Error(`unexpected fetch ${String(url)}`);
  if (init?.method === "PUT") {
    puts++;
    server = JSON.parse(String(init.body));
    return Promise.resolve(new Response("{}", { status: 200 }));
  }
  const body = JSON.stringify({ exists: true, bookmarks: server, missing: [] });
  return Promise.resolve(new Response(body, { status: 200 }));
}

const bm = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  url: `/explorer/view/${id}`,
  created_at: 0,
  ...extra,
});

const folder = (id: string, children: unknown[]) => ({ id, type: "folder", name: id, collapsed: false, children });

const ids = (items: readonly BookmarkItem[]): string[] => items.map((it) => it.id);

// Seed the server tree and pull it into the cache (hydrate is once-only, so
// every later seed goes through the poll path).
async function seed(items: unknown[]): Promise<void> {
  server = JSON.parse(JSON.stringify(items));
  await refreshBookmarks();
  puts = 0;
}

beforeAll(async () => {
  globalThis.fetch = fakeFetch as typeof fetch;
  await hydrateBookmarks();
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  puts = 0;
  takeLastAddedBookmarkId();
});

describe("an old payload's pins", () => {
  test("read as ordinary bookmarks, in the same order (they were the head, so they stay on top)", async () => {
    await seed([bm("p1", { pinned: true }), bm("p2", { pinned: true }), bm("a"), folder("f", [bm("x")])]);
    const items = loadBookmarks();
    expect(ids(items)).toEqual(["p1", "p2", "a", "f"]);
    for (const it of items) expect("pinned" in it).toBe(false);
  });

  test("are never written back: the next write carries no `pinned` key", async () => {
    await seed([bm("p1", { pinned: true }), bm("a")]);
    await addBookmark("new", "/explorer/view/new");
    expect(puts).toBe(1);
    expect(JSON.stringify(server)).not.toContain("pinned");
  });

  test("a former pin moves like any row: to the top, into a folder", async () => {
    await seed([bm("p1", { pinned: true }), bm("a"), folder("f", [bm("x")])]);
    await moveItem("a", null, 0);
    expect(ids(loadBookmarks())).toEqual(["a", "p1", "f"]);
    await moveItem("p1", "f", 1);
    const f = loadBookmarks().find((it) => it.id === "f");
    expect(f && "children" in f ? ids(f.children) : []).toEqual(["x", "p1"]);
  });
});

describe("addBookmark", () => {
  test("lands at index 0 of the top level, above folders too — newest first", async () => {
    await seed([folder("f", [bm("x")]), bm("a")]);
    await addBookmark("one", "/explorer/view/one");
    await addBookmark("two", "/explorer/view/two");
    expect(loadBookmarks().map((it) => it.name)).toEqual(["two", "one", "f", "a"]);
    // The sidebar scrolls the newest row into view.
    expect(takeLastAddedBookmarkId()).toBe(loadBookmarks()[0].id);
  });

  test("dedupes the name as before", async () => {
    await seed([bm("a")]);
    await addBookmark("a", "/explorer/view/other");
    expect(loadBookmarks()[0].name).toBe("a-1");
  });

  test("refuses Home — no write, nothing to scroll to", async () => {
    await seed([bm("a")]);
    for (const url of ["/home", "/home?x=1", "/", "/?_tabs=1", "/home#top"]) await addBookmark("Home", url);
    expect(puts).toBe(0);
    expect(ids(loadBookmarks())).toEqual(["a"]);
    expect(takeLastAddedBookmarkId()).toBeNull();
  });
});

describe("Home", () => {
  test("isHomeBookmarkUrl: the path before ? or #, whole — /home or /", () => {
    for (const url of ["/home", "/home?view=grid", "/home#x", "/", "/?a=b", ""]) expect(isHomeBookmarkUrl(url)).toBe(true);
    for (const url of ["/home/x", "/homes", "/apps", "/explorer/view/home", "http://127.0.0.1:8000/home"])
      expect(isHomeBookmarkUrl(url)).toBe(false);
  });

  test("a Home bookmark an old payload carries is left out, at any depth; its folder stays", async () => {
    await seed([bm("h", { url: "/home" }), bm("a"), folder("f", [bm("h2", { url: "/" })]), bm("m", { url: "/mounts" })]);
    const items = loadBookmarks();
    // `/mounts` is a legacy url that rewrites to `/` (router rewriteLegacyUrl).
    expect(ids(items)).toEqual(["a", "f"]);
    const f = items[1];
    expect("children" in f ? f.children : null).toEqual([]);
  });
});
