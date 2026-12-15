import { describe, expect, test } from "bun:test";

import { awaitRowEntry, makeEntryCache } from "./row-kind-wait";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const later = <T>(ms: number, v: T) => new Promise<T>((r) => setTimeout(() => r(v), ms));

describe("makeEntryCache", () => {
  test("asks once per path; a failure is forgotten so the next ask retries", async () => {
    const asked: string[] = [];
    let fail = true;
    const cache = makeEntryCache(async (p) => {
      asked.push(p);
      if (fail) throw new Error("boom");
      return p + "/index.html";
    });
    expect(await cache.get("/a")).toBeNull();
    fail = false;
    expect(await cache.get("/a")).toBe("/a/index.html");
    expect(await cache.get("/a")).toBe("/a/index.html");
    expect(asked).toEqual(["/a", "/a"]);
    cache.clear();
    await cache.get("/a");
    expect(asked).toEqual(["/a", "/a", "/a"]);
  });
});

describe("awaitRowEntry", () => {
  test("an answer inside the window opens the menu once, with it", async () => {
    const shows: [string | null, boolean][] = [];
    awaitRowEntry(later(5, "/app/index.html"), 50, () => true, (e, l) => shows.push([e, l]));
    await sleep(80);
    expect(shows).toEqual([["/app/index.html", false]]);
  });

  test("a late app answer opens the plain menu at the deadline, then upgrades it", async () => {
    const shows: [string | null, boolean][] = [];
    awaitRowEntry(later(60, "/app/index.html"), 20, () => true, (e, l) => shows.push([e, l]));
    await sleep(40);
    expect(shows).toEqual([[null, false]]);
    await sleep(40);
    expect(shows).toEqual([
      [null, false],
      ["/app/index.html", true],
    ]);
  });

  test("a late plain answer changes nothing", async () => {
    const shows: [string | null, boolean][] = [];
    awaitRowEntry(later(40, null), 10, () => true, (e, l) => shows.push([e, l]));
    await sleep(70);
    expect(shows).toEqual([[null, false]]);
  });

  test("cancelled (Escape, scroll, navigation) before either: nothing opens", async () => {
    let alive = true;
    const shows: unknown[] = [];
    awaitRowEntry(later(40, "/app/index.html"), 20, () => alive, (e) => shows.push(e));
    alive = false;
    await sleep(70);
    expect(shows).toEqual([]);
  });

  test("cancelled after the deadline: no late upgrade", async () => {
    let alive = true;
    const shows: unknown[] = [];
    awaitRowEntry(later(50, "/app/index.html"), 10, () => alive, (e) => shows.push(e));
    await sleep(25);
    alive = false;
    await sleep(50);
    expect(shows).toEqual([null]);
  });
});
