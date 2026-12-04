// Pinned bookmarks (bookmarks.ts): a new bookmark lands right after the
// pinned head of the top-level array.
//
// A fetch stub, not `mock.module("@platform/lib/api")` — a module mock is
// process-wide in bun and breaks unrelated suites (FilesHome.render.test.tsx
// has the full story). GET /api/bookmarks serves `server`; PUT replaces it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  addBookmark,
  hydrateBookmarks,
  loadBookmarks,
  refreshBookmarks,
  type BookmarkItem,
} from "@platform/lib/bookmarks";

let server: BookmarkItem[] = [];
const realFetch = globalThis.fetch;

function fakeFetch(url: string | URL, init?: RequestInit): Promise<Response> {
  if (String(url) !== "/api/bookmarks") throw new Error(`unexpected fetch ${String(url)}`);
  if (init?.method === "PUT") {
    server = JSON.parse(String(init.body));
    return Promise.resolve(new Response("{}", { status: 200 }));
  }
  const body = JSON.stringify({ exists: true, bookmarks: server, missing: [] });
  return Promise.resolve(new Response(body, { status: 200 }));
}

const bm = (id: string, pinned = false): BookmarkItem => ({
  id,
  name: id,
  url: `/explorer/view/${id}`,
  created_at: 0,
  ...(pinned ? { pinned: true } : {}),
});

// Seed the server tree and pull it into the cache (hydrate is once-only, so
// every later seed goes through the poll path).
async function seed(items: BookmarkItem[]): Promise<void> {
  server = JSON.parse(JSON.stringify(items));
  await refreshBookmarks();
}

beforeAll(async () => {
  globalThis.fetch = fakeFetch as typeof fetch;
  await hydrateBookmarks();
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe("mutators", () => {
  test("addBookmark lands right after the pinned head", async () => {
    await seed([bm("p1", true), bm("p2", true), bm("a")]);
    await addBookmark("new", "/explorer/view/new");
    const names = loadBookmarks().map((it) => it.name);
    expect(names).toEqual(["p1", "p2", "new", "a"]);
  });

  test("addBookmark with no pins still opens the list", async () => {
    await seed([bm("a"), bm("b")]);
    await addBookmark("new", "/explorer/view/new");
    expect(loadBookmarks().map((it) => it.name)).toEqual(["new", "a", "b"]);
  });
});
