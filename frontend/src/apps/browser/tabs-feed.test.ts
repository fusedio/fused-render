import { describe, expect, test } from "bun:test";
import { createTabsFeed, parseSnapshot, type TabsFeedEnv, type TabsSnapshot } from "./tabs-feed";

// A scripted server: each request waits until the test answers it, so nothing depends on timing.
function harness() {
  const requests: { url: string; held: boolean; signal: AbortSignal; answer: (status: number, body?: unknown) => void }[] = [];
  const waiters: (() => void)[] = [];
  let hidden = false;
  let onVis: (() => void) | null = null;
  const sleeps: { ms: number; wake: () => void }[] = [];
  const req = (held: boolean) => (url: string, signal: AbortSignal) =>
    new Promise<Response>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      requests.push({
        url,
        held,
        signal,
        answer: (status, body) => resolve(new Response(body === undefined ? null : JSON.stringify(body), { status })),
      });
      for (const w of waiters.splice(0)) w();
    });
  const env: TabsFeedEnv = {
    fetchNow: req(false),
    fetchHeld: req(true),
    hidden: () => hidden,
    onVisibility: (cb) => {
      onVis = cb;
      return () => {
        onVis = null;
      };
    },
    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        const wake = () => resolve();
        sleeps.push({ ms, wake });
        signal.addEventListener("abort", wake, { once: true });
        for (const w of waiters.splice(0)) w();
      }),
    now: () => 0,
  };
  /** Resolves once `n` requests have been made. */
  const nth = async (n: number) => {
    while (requests.length < n) await new Promise<void>((r) => waiters.push(r));
    return requests[n - 1];
  };
  const sleptOnce = async (n: number) => {
    while (sleeps.length < n) await new Promise<void>((r) => waiters.push(r));
    return sleeps[n - 1];
  };
  return {
    env,
    requests,
    nth,
    sleptOnce,
    setHidden(v: boolean) {
      hidden = v;
      onVis?.();
    },
  };
}

const list = (rev: number, ids: string[] = []) => ({
  tabs: ids.map((id) => ({ id })),
  engine: { usable: true, reason: "" },
  rev,
});

describe("the browser tabs feed", () => {
  test("reads the list, then long-polls on the registry's rev, one request at a time", async () => {
    const h = harness();
    const feed = createTabsFeed(h.env);
    const got: TabsSnapshot[] = [];
    const off = feed.subscribe((s) => got.push(s));
    const first = await h.nth(1);
    expect(first.url).toBe("/api/browser-tabs/tabs");
    expect(first.held).toBe(false);
    first.answer(200, list(7, ["bt_a"]));
    const second = await h.nth(2);
    expect(second.url).toBe("/api/browser-tabs/tabs?since=7&wait=25");
    expect(second.held).toBe(true);
    expect(got[got.length - 1]).toMatchObject({ state: "ok", rev: 7, tabs: [{ id: "bt_a" }] });
    second.answer(200, list(8, []));
    const third = await h.nth(3);
    expect(third.url).toBe("/api/browser-tabs/tabs?since=8&wait=25");
    expect(feed.snapshot().tabs).toEqual([]);
    off();
    expect(third.signal.aborted).toBe(true);
  });

  test("a 404 is the feature off", async () => {
    const h = harness();
    const feed = createTabsFeed(h.env);
    const off = feed.subscribe(() => {});
    (await h.nth(1)).answer(404, { error: "Not found" });
    await h.sleptOnce(1);
    expect(feed.snapshot().state).toBe("off");
    off();
  });

  test("two failures in a row read as lost, keeping the last list", async () => {
    const h = harness();
    const feed = createTabsFeed(h.env);
    const off = feed.subscribe(() => {});
    (await h.nth(1)).answer(200, list(1, ["bt_a"]));
    (await h.nth(2)).answer(500);
    (await h.sleptOnce(1)).wake();
    (await h.nth(3)).answer(500);
    await h.sleptOnce(2);
    expect(feed.snapshot()).toMatchObject({ state: "lost", rev: 1, tabs: [{ id: "bt_a" }] });
    off();
  });

  test("hidden: the held request is dropped and nothing is asked until shown", async () => {
    const h = harness();
    const feed = createTabsFeed(h.env);
    const off = feed.subscribe(() => {});
    (await h.nth(1)).answer(200, list(3));
    const held = await h.nth(2);
    h.setHidden(true);
    expect(held.signal.aborted).toBe(true);
    await h.sleptOnce(1); // parked
    expect(h.requests.length).toBe(2);
    h.setHidden(false);
    const again = await h.nth(3);
    expect(again.url).toBe("/api/browser-tabs/tabs?since=3&wait=25");
    off();
  });

  test("a snapshot from another document is checked", () => {
    expect(parseSnapshot(JSON.stringify({ state: "ok", tabs: [], engine: null, rev: 2 }))).toEqual({ state: "ok", tabs: [], engine: null, rev: 2 });
    expect(parseSnapshot("{")).toBeNull();
    expect(parseSnapshot(JSON.stringify({ state: "weird", tabs: [] }))).toBeNull();
    expect(parseSnapshot(null)).toBeNull();
  });
});
