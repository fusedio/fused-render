// The listing feed: one read and one long-poll for the document, however many
// readers — and the merge, the generation guard and the replay that make that
// safe to share.
import { afterEach, describe, expect, test } from "bun:test";

import type { Task } from "@platform/lib/api";
import {
  CATCH_UP_SETTLE_MS,
  CHANGES_BACKOFF_MS,
  LISTING_FLOOR_MS,
  draftDeltaMoved,
  onDraftChange,
  dropListingKeys,
  listingFeedLive,
  onGone,
  readListing,
  readListingOnce,
  readTasksSeenForTests,
  refreshListing,
  rememberListing,
  resetListingFeedForTests,
  subscribeListing,
  type ListingEnv,
  type ListingEvent,
} from "./tasksPulse";

const row = (key: string, last_active = 1): Task =>
  ({ key, task_id: key.toUpperCase(), project: "/proj", session_id: key, last_active }) as Task;

/** A scripted change-poll and a scripted listing, with every timer recorded
 *  rather than run. */
function env(script: unknown[], listings: unknown[]) {
  const urls: string[] = [];
  const waits: number[] = [];
  const floors: number[] = [];
  let pokeFn: (() => void) | null = null;
  let floorFn: (() => void) | null = null;
  let reads = 0;
  let i = 0;
  const e: ListingEnv & {
    urls: string[];
    waits: number[];
    floors: number[];
    readCount(): number;
    poke(): void;
    tick(): void;
  } = {
    urls,
    waits,
    floors,
    readCount: () => reads,
    poke: () => pokeFn?.(),
    tick: () => floorFn?.(),
    fetch: (url) => {
      urls.push(url);
      const next = script[i++];
      if (next === "boom") return Promise.reject(new Error("offline"));
      if (next === undefined) return new Promise(() => {}); // park forever
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(next) });
    },
    hidden: () => false,
    whenVisible: () => ({ promise: new Promise<void>(() => {}), cancel: () => {} }),
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
    tasks: () => {
      const answer = listings[Math.min(reads++, listings.length - 1)];
      if (answer === "boom") return Promise.reject(new Error("no such folder"));
      return Promise.resolve(answer as { tasks?: Task[]; generation?: number });
    },
    pokes: (fn) => {
      pokeFn = fn;
      return () => {
        pokeFn = null;
      };
    },
    every: (ms, fn) => {
      floors.push(ms);
      floorFn = fn;
      return () => {
        floorFn = null;
      };
    },
  };
  return e;
}

const settle = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

afterEach(() => {
  resetListingFeedForTests();
});

describe("subscribeListing", () => {
  test("N subscribers, ONE listing read and ONE long-poll", async () => {
    const e = env([{ generation: 1 }], [{ tasks: [row("a")] }]);
    const seen: ListingEvent[][] = [[], [], []];
    const offs = seen.map((bucket) => subscribeListing((ev) => bucket.push(ev), e));
    await settle();
    // The cards wall's whole bug in one assertion: twelve mounts used to be
    // twelve of each of these.
    expect(e.readCount()).toBe(1);
    // ONE loop, which is one handshake (`since=-1`) and then the real wait.
    // Three loops would open three handshakes.
    expect(e.urls).toEqual([
      "/api/tasks/changes?since=-1&wait=25",
      "/api/tasks/changes?since=1&wait=25",
    ]);
    // …and every reader got the rows.
    for (const bucket of seen) {
      expect(bucket[bucket.length - 1].rows.map((t) => t.key)).toEqual(["a"]);
    }
    for (const off of offs) off();
    expect(listingFeedLive()).toBe(false);
  });

  test("a subscriber that throws on a delta does not end the long-poll", async () => {
    // Two deltas; the first subscriber throws on the first one. The loop must
    // still ask again and deliver the second — with `syncFeedLane` this loop is
    // the sidebar's only poller, and a dead loop would leave it with none.
    const e = env(
      [{ generation: 1 }, { generation: 2, rows: [row("b")] }, { generation: 3, rows: [row("c")] }],
      [{ tasks: [row("a")], generation: 1 }],
    );
    let threw = 0;
    const seen: ListingEvent[] = [];
    const offBad = subscribeListing((ev) => {
      if (ev.delta && threw === 0) {
        threw += 1;
        throw new Error("bad subscriber");
      }
    }, e);
    const off = subscribeListing((ev) => seen.push(ev), e);
    await settle();
    expect(threw).toBe(1);
    expect(e.urls).toContain("/api/tasks/changes?since=3&wait=25");
    expect(seen[seen.length - 1].rows.map((t) => t.key).sort()).toEqual(["a", "b", "c"]);
    offBad();
    off();
  });

  test("a late subscriber is replayed the rows it missed, synchronously", async () => {
    const e = env([], [{ tasks: [row("a")] }]);
    const first = subscribeListing(() => {}, e);
    await settle();
    const late: ListingEvent[] = [];
    const second = subscribeListing((ev) => late.push(ev), e);
    // No await: a card mounted five minutes in must not wear a skeleton until
    // something happens to change.
    expect(late.length).toBe(1);
    expect(late[0].rows.map((t) => t.key)).toEqual(["a"]);
    expect(late[0].delta).toBeNull();
    expect(e.readCount()).toBe(1); // and it cost no second read
    first();
    second();
  });

  test("the poll stops with the last subscriber and starts again with the next", async () => {
    const e = env([{ generation: 1 }], [{ tasks: [] }]);
    const off = subscribeListing(() => {}, e);
    await settle();
    expect(listingFeedLive()).toBe(true);
    off();
    expect(listingFeedLive()).toBe(false);
    const e2 = env([], [{ tasks: [row("b")] }]);
    const off2 = subscribeListing(() => {}, e2);
    await settle();
    expect(e2.readCount()).toBe(1);
    off2();
  });

  test("a delta is MERGED, not re-read: the rows fold in and the order holds", async () => {
    const e = env(
      [{ generation: 1 }, { generation: 2, rows: [row("b", 9)] }],
      [{ tasks: [row("a", 1)] }],
    );
    const seen: ListingEvent[] = [];
    const off = subscribeListing((ev) => seen.push(ev), e);
    await settle();
    off();
    // ONE listing read for both events — the delta cost no `GET /api/tasks`.
    expect(e.readCount()).toBe(1);
    const last = seen[seen.length - 1];
    // `last_active` descending, the one ordering promise mergeTaskChanges keeps.
    expect(last.rows.map((t) => t.key)).toEqual(["b", "a"]);
    expect(last.delta?.rows.map((t) => t.key)).toEqual(["b"]);
  });

  test("THE SEEN MAP RIDES THE FEED: another window's dismissal lands here", async () => {
    // Two-window sync test, 2026-12-08: window A stamped a completion seen and
    // window B's green dot stayed lit until a reload, because B's feed was
    // running and the pulse (the only answer that carried the map) was never
    // polled again. An answer with no rows is exactly how the news arrives.
    const e = env(
      [
        { generation: 1, seen: { a: 5 } },
        { generation: 2, rows: [], gone: [], seen: { a: 7, b: 3 } },
      ],
      [{ tasks: [row("a")] }],
    );
    const off = subscribeListing(() => {}, e);
    await settle();
    off();
    expect(readTasksSeenForTests()).toEqual({ a: 7, b: 3 });
  });

  test("a `gone` key leaves the rows and reaches onGone", async () => {
    const e = env([{ generation: 1 }, { generation: 2, gone: ["a"] }], [{ tasks: [row("a")] }]);
    const gone: string[][] = [];
    const offGone = onGone((keys) => gone.push(keys));
    const seen: ListingEvent[] = [];
    const off = subscribeListing((ev) => seen.push(ev), e);
    await settle();
    off();
    offGone();
    expect(seen[seen.length - 1].rows).toEqual([]);
    expect(gone).toEqual([["a"]]);
  });

  test("a full listing OLDER than a delta already folded in is dropped", async () => {
    // The delta takes the feed to generation 5; the refresh that follows answers
    // from generation 4 — a read that left before it. Applying it would roll the
    // rows back (bugbot #892).
    const e = env(
      [{ generation: 1 }, { generation: 5, rows: [row("b", 9)] }],
      [
        { tasks: [row("a", 1)], generation: 1 },
        { tasks: [row("a", 1)], generation: 4 },
      ],
    );
    const seen: ListingEvent[] = [];
    const off = subscribeListing((ev) => seen.push(ev), e);
    await settle();
    refreshListing();
    await settle();
    off();
    expect(e.readCount()).toBe(2); // the stale read HAPPENED…
    // …and was thrown away: the merged rows are still what is held.
    expect(seen[seen.length - 1].rows.map((t) => t.key)).toEqual(["b", "a"]);
    expect(readListing()?.map((t) => t.key)).toEqual(["b", "a"]);
  });

  test("THE GENERATION DIES WITH THE FEED, so a restarted server is caught up", async () => {
    // BUGBOT, 2026-09-15. `listingGen` guards against a full read that left
    // BEFORE a delta which landed after it — a race that only exists inside one
    // running feed. Carried across a teardown it is a claim about a counter this
    // session has stopped following: a server that restarted counts from zero
    // again, so the next feed's first listing is "older" than the number we were
    // holding, gets dropped, and the page keeps the remembered pre-restart rows
    // with every later delta folding into them.
    const first = env([{ generation: 1 }, { generation: 9, rows: [row("b", 9)] }], [
      { tasks: [row("a")], generation: 9 },
    ]);
    const off = subscribeListing(() => {}, first);
    await settle();
    off();

    // The server came back and counts from 1 again.
    const second = env([], [{ tasks: [row("c")], generation: 1 }]);
    const seen: ListingEvent[] = [];
    const off2 = subscribeListing((ev) => seen.push(ev), second);
    await settle();
    off2();
    // The replay of the remembered rows first, then the new server's listing —
    // which must WIN rather than be dropped as stale.
    expect(seen[seen.length - 1].rows.map((t) => t.key)).toEqual(["c"]);
    expect(readListing()?.map((t) => t.key)).toEqual(["c"]);
  });

  test("…and the guard still holds INSIDE one feed", async () => {
    // The teardown reset must not become "no guard at all": within a live feed a
    // full read older than a folded-in delta is still dropped (bugbot #892, the
    // case above it).
    const e = env([{ generation: 1 }, { generation: 5, rows: [row("b", 9)] }], [
      { tasks: [row("a", 1)], generation: 5 },
      { tasks: [row("a", 1)], generation: 4 },
    ]);
    const seen: ListingEvent[] = [];
    const off = subscribeListing((ev) => seen.push(ev), e);
    await settle();
    refreshListing();
    await settle();
    off();
    expect(seen[seen.length - 1].rows.map((t) => t.key)).toEqual(["b", "a"]);
  });

  test("`full` forgets the generation first, so the catch-up read is accepted", async () => {
    const e = env(
      [{ generation: 1 }, { generation: 9, rows: [row("b", 9)] }, { generation: 2, full: true }],
      [
        { tasks: [row("a")], generation: 1 },
        // A server that restarted and counts from zero again.
        { tasks: [row("c")], generation: 2 },
      ],
    );
    const seen: ListingEvent[] = [];
    const off = subscribeListing((ev) => seen.push(ev), e);
    await settle();
    off();
    expect(seen[seen.length - 1].rows.map((t) => t.key)).toEqual(["c"]);
  });

  test("A RESTART'S CATCH-UP LISTING WINS OVER A DELTA THAT BEAT IT HOME", async () => {
    // BUGBOT, 2026-09-15. `full` forgot the generation and asked for a whole new
    // listing, but kept long-polling — so a delta arriving in the window BEHIND
    // that read was merged into the rows still held (the PRE-restart listing)
    // and wrote `listingGen` from the new server's counter. The catch-up listing
    // then looked older than what was on screen, was dropped, and the page kept
    // a mixture of pre-restart rows and post-restart deltas until somebody
    // reloaded.
    //
    // The listing here is deliberately SLOW: it is handed over only after the
    // delta has been offered, which is the whole shape of the bug.
    // A HOLDER rather than a bare `let`: TS's control flow cannot see the
    // Promise executor run, so a plain variable narrows to `never` at the call
    // below even though it is assigned before we get there.
    const catchUp: { release: (() => void) | null } = { release: null };
    let listingNo = 0;
    const e = env(
      [
        { generation: 1 },
        { generation: 2, full: true },
        // The restarted server's first real change, home before the listing.
        { generation: 1, rows: [row("delta", 5)] },
      ],
      [],
    );
    e.tasks = () => {
      listingNo += 1;
      if (listingNo === 1) return Promise.resolve({ tasks: [row("pre", 9)], generation: 40 });
      // The catch-up read, from a server counting from zero again.
      return new Promise((resolve) => {
        catchUp.release = () => resolve({ tasks: [row("post", 1)], generation: 2 });
      });
    };
    const seen: ListingEvent[] = [];
    const off = subscribeListing((ev) => seen.push(ev), e);
    await settle();
    // The delta was offered while the catch-up was still in the air and must NOT
    // have been folded into the pre-restart rows.
    expect(seen[seen.length - 1].rows.map((t) => t.key)).toEqual(["pre"]);
    catchUp.release?.();
    await settle();
    off();
    // …and the catch-up listing is what the page ends on — whole, not mixed.
    expect(seen[seen.length - 1].rows.map((t) => t.key)).toEqual(["post"]);
    expect(readListing()?.map((t) => t.key)).toEqual(["post"]);
    // The watcher sat out after `full`, as the Tasks page's own loop did.
    expect(e.waits).toContain(CATCH_UP_SETTLE_MS);
  });

  test("a FAILED read does not leave its verdict behind for the next feed", async () => {
    // BUGBOT, 2026-09-15. A failed read forgets the rows, so the replay at the
    // top of `subscribeListing` fell through to `{rows: [], failed: true}` — and
    // the next mount drew "could not be loaded" over an empty list before it had
    // asked anything, throwing away the provisional rows the Tasks page seeds
    // from the pulse store. That verdict was about a server we had stopped
    // asking.
    const bad = env([], ["boom"]);
    const off = subscribeListing(() => {}, bad);
    await settle();
    off();

    const good = env([], [{ tasks: [row("a")] }]);
    const seen: ListingEvent[] = [];
    const off2 = subscribeListing((ev) => seen.push(ev), good);
    // The very first thing the new subscriber hears must not be a failure.
    expect(seen.map((ev) => ev.failed)).not.toContain(true);
    await settle();
    off2();
    expect(seen[seen.length - 1].rows.map((t) => t.key)).toEqual(["a"]);
    expect(seen[seen.length - 1].failed).toBe(false);
  });

  test("a burst of pokes is ONE read", async () => {
    const e = env([{ generation: 1 }], [{ tasks: [row("a")] }]);
    const off = subscribeListing(() => {}, e);
    await settle();
    expect(e.readCount()).toBe(1);
    // `focus`, `storage` and `tasks-changed` all fire for one turn ending.
    e.poke();
    e.poke();
    e.poke();
    await settle();
    expect(e.readCount()).toBe(2);
    off();
  });

  test("a poke after the last unsubscribe reads nothing", async () => {
    const e = env([{ generation: 1 }], [{ tasks: [] }]);
    const off = subscribeListing(() => {}, e);
    await settle();
    off();
    refreshListing();
    await settle();
    expect(e.readCount()).toBe(1);
  });

  test("a failed read is `[]` and `failed`, and forgets the rows it was holding", async () => {
    const e = env([], [{ tasks: [row("a")] }, "boom"]);
    const seen: ListingEvent[] = [];
    const off = subscribeListing((ev) => seen.push(ev), e);
    await settle();
    refreshListing();
    await settle();
    off();
    const last = seen[seen.length - 1];
    expect(last.rows).toEqual([]);
    expect(last.failed).toBe(true);
    // Never rows kept over a server that has since gone away (#1079).
    expect(readListing()).toBeNull();
  });

  test("the floor refresh is its own clock, at the page's old 20s", async () => {
    const e = env([{ generation: 1 }], [{ tasks: [row("a")] }]);
    const off = subscribeListing(() => {}, e);
    await settle();
    expect(e.floors).toEqual([LISTING_FLOOR_MS]);
    e.tick();
    await settle();
    expect(e.readCount()).toBe(2);
    off();
  });

  test("a failed change-poll backs off and carries on", async () => {
    const e = env([{ generation: 1 }, "boom", { generation: 2, rows: [row("b", 9)] }], [
      { tasks: [row("a")] },
    ]);
    const seen: ListingEvent[] = [];
    const off = subscribeListing((ev) => seen.push(ev), e);
    await settle();
    off();
    expect(e.waits).toContain(CHANGES_BACKOFF_MS);
    expect(seen[seen.length - 1].rows.map((t) => t.key)).toEqual(["b", "a"]);
  });

  test("a hidden tab sits the long-poll out entirely", async () => {
    const e = env([{ generation: 1 }], [{ tasks: [] }]);
    const off = subscribeListing(() => {}, { ...e, hidden: () => true });
    await settle();
    off();
    expect(e.urls.length).toBe(0);
  });

  test("unsubscribing aborts the in-flight long-poll", async () => {
    let signal: AbortSignal | undefined;
    const e = env([{ generation: 1 }], [{ tasks: [] }]);
    const off = subscribeListing(() => {}, {
      ...e,
      fetch: (url, init) => {
        signal = init?.signal;
        return e.fetch(url, init);
      },
    });
    await settle();
    off();
    expect(signal?.aborted).toBe(true);
  });

  test("rows with no key are dropped from the listing rather than rendered", async () => {
    const e = env([], [{ tasks: [row("a"), null, { title: "no key" }] }]);
    const seen: ListingEvent[] = [];
    const off = subscribeListing((ev) => seen.push(ev), e);
    await settle();
    off();
    expect(seen[seen.length - 1].rows.map((t) => t.key)).toEqual(["a"]);
  });
});

describe("readListingOnce", () => {
  const keys = (rows: Task[]) => rows.map((t) => t.key);

  interface Gate<T> {
    promise: Promise<T>;
    open(value: T): void;
  }
  function gate<T>(): Gate<T> {
    let open!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      open = r;
    });
    return { promise, open };
  }

  /** A live feed whose listing reads are held open until the test lets each
   *  one land, so "a read in flight" is a state the test can stand in. */
  function slowEnv(script: unknown[] = [{ generation: 1 }]) {
    const reads: Gate<{ tasks: Task[] }>[] = [];
    const e = env(script, []);
    return {
      env: { ...e, tasks: () => {
        const g = gate<{ tasks: Task[] }>();
        reads.push(g);
        return g.promise;
      } } as ListingEnv,
      reads,
      async land(i: number, ...keysToServe: string[]) {
        reads[i].open({ tasks: keysToServe.map((k) => row(k)) });
        await settle();
      },
    };
  }

  test("NO FEED HERE: one plain read, and nothing is left running", async () => {
    let reads = 0;
    const read = async () => {
      reads += 1;
      return { tasks: [row("a"), null, { title: "no key" }] as unknown as Task[] };
    };
    for (const fresh of [false, true]) {
      const answer = readListingOnce({ fresh }, read);
      // Started nothing: no feed, so no `/api/tasks/changes`, no socket.
      expect(listingFeedLive()).toBe(false);
      expect(keys(await answer)).toEqual(["a"]); // the feed's own row filter
    }
    expect(reads).toBe(2);
    await settle();
    expect(listingFeedLive()).toBe(false);
  });

  test("no feed: a failed read rejects with its error", async () => {
    const read = () => Promise.reject(new Error("no such folder"));
    await expect(readListingOnce({}, read)).rejects.toThrow("no such folder");
    expect(listingFeedLive()).toBe(false);
  });

  test("the held rows, with no read of its own, while the feed is live", async () => {
    const e = env([{ generation: 1 }], [{ tasks: [row("a")] }]);
    const off = subscribeListing(() => {}, e);
    await settle();
    expect(keys(await readListingOnce())).toEqual(["a"]);
    expect(e.readCount()).toBe(1);
    off();
  });

  test("a read already on its way answers an unforced caller, at no extra cost", async () => {
    const e = env([], [{ tasks: [row("a")] }]);
    const off = subscribeListing(() => {}, e);
    // The feed's first read has left and not landed.
    expect(keys(await readListingOnce())).toEqual(["a"]);
    expect(e.readCount()).toBe(1);
    off();
  });

  test("`fresh` during a read: that read still lands, then ONE follow-up answers every caller", async () => {
    const f = slowEnv();
    const seen: ListingEvent[] = [];
    const off = subscribeListing((ev) => seen.push(ev), f.env);
    await f.land(0, "a");
    refreshListing(); // the feed's own read, now in flight
    await settle();
    expect(f.reads.length).toBe(2);
    const answers = [1, 2, 3].map(() => readListingOnce({ fresh: true }));
    await settle();
    expect(f.reads.length).toBe(2); // nobody threw the read in flight away
    await f.land(1, "b");
    // It landed and every listener heard it…
    expect(keys(seen[seen.length - 1].rows)).toEqual(["b"]);
    // …and it started before the callers asked, so one more read answers them.
    expect(f.reads.length).toBe(3);
    await f.land(2, "c");
    for (const rows of await Promise.all(answers)) expect(keys(rows)).toEqual(["c"]);
    expect(f.reads.length).toBe(3);
    off();
  });

  test("retries spaced under a slow read: every read lands, back to back", async () => {
    // useTaskId's retries are 0.9 s apart; a cold listing here takes 2 s.
    const f = slowEnv();
    const seen: ListingEvent[] = [];
    const off = subscribeListing((ev) => seen.push(ev), f.env);
    await f.land(0, "a");
    const first = readListingOnce({ fresh: true }); // t = 0: starts a read
    await settle();
    const second = readListingOnce({ fresh: true }); // t = 0.9 s: waits
    const third = readListingOnce({ fresh: true }); // t = 1.8 s: waits
    await settle();
    expect(f.reads.length).toBe(2);
    await f.land(1, "b"); // t = 2 s
    expect(keys(await first)).toEqual(["b"]);
    expect(f.reads.length).toBe(3);
    await f.land(2, "c");
    expect(keys(await second)).toEqual(["c"]);
    expect(keys(await third)).toEqual(["c"]);
    // Three reads started, three listings published: none thrown away.
    expect(seen.filter((ev) => ev.delta === null && !ev.failed).length).toBe(3);
    off();
  });

  test("`needs`: held rows that have it are the answer; rows that do not buy a read", async () => {
    const e = env([{ generation: 1 }], [{ tasks: [row("a")] }, { tasks: [row("a"), row("new")] }]);
    const off = subscribeListing(() => {}, e);
    await settle();
    const has = (key: string) => (rows: Task[]) => rows.some((t) => t.key === key);
    expect(keys(await readListingOnce({ needs: has("a") }))).toEqual(["a"]);
    expect(e.readCount()).toBe(1);
    expect(keys(await readListingOnce({ needs: has("new") }))).toEqual(["a", "new"]);
    expect(e.readCount()).toBe(2);
    off();
  });

  test("after a hidden spell, a read started after waking makes the held rows current again", async () => {
    let hidden = false;
    let wake: () => void = () => {};
    const second = gate<unknown>();
    const e = env([{ generation: 1 }], [{ tasks: [row("a")] }, { tasks: [row("b")] }, { tasks: [row("c")] }]);
    let polls = 0;
    const off = subscribeListing(() => {}, {
      ...e,
      fetch: (url, init) =>
        polls++ === 1
          ? second.promise.then((body) => ({ ok: true, status: 200, json: async () => body }))
          : e.fetch(url, init),
      hidden: () => hidden,
      whenVisible: () => ({
        promise: new Promise<void>((r) => {
          wake = r;
        }),
        cancel: () => {},
      }),
    });
    await settle();
    // The tab hides; the long-poll answers once more and then sits it out.
    hidden = true;
    second.open({ generation: 1 });
    await settle();
    expect(keys(await readListingOnce())).toEqual(["b"]); // behind: a read
    expect(e.readCount()).toBe(2);
    // Back: the long-poll's next wait has nothing to say for a while…
    hidden = false;
    wake();
    await settle();
    // …so the first unforced caller still reads, and that read, started after
    // waking, makes the rows current: the next caller takes them as held.
    expect(keys(await readListingOnce())).toEqual(["c"]);
    expect(e.readCount()).toBe(3);
    expect(keys(await readListingOnce())).toEqual(["c"]);
    expect(e.readCount()).toBe(3);
    off();
  });

  test("held rows are not current before the long-poll's first answer", async () => {
    const e = env([], [{ tasks: [row("a")] }, { tasks: [row("b")] }]); // the poll never answers
    const off = subscribeListing(() => {}, e);
    await settle();
    expect(keys(await readListingOnce())).toEqual(["b"]);
    expect(e.readCount()).toBe(2);
    off();
  });

  test("…nor while it backs off after an error", async () => {
    const e = env([{ generation: 1 }, "boom"], [{ tasks: [row("a")] }, { tasks: [row("b")] }]);
    const off = subscribeListing(() => {}, {
      ...e,
      sleep: () => new Promise<void>(() => {}), // stays in the backoff
    });
    await settle();
    expect(keys(await readListingOnce())).toEqual(["b"]);
    expect(e.readCount()).toBe(2);
    off();
  });

  test("a failed read rejects every caller waiting on it", async () => {
    const e = env([{ generation: 1 }], [{ tasks: [row("a")] }, "boom"]);
    const off = subscribeListing(() => {}, e);
    await settle();
    await expect(readListingOnce({ fresh: true })).rejects.toThrow("no such folder");
    off();
  });

  test("a read the generation guard drops answers with the newer rows held", async () => {
    const e = env(
      [{ generation: 1 }, { generation: 5, rows: [row("b", 9)] }],
      [
        { tasks: [row("a", 1)], generation: 1 },
        { tasks: [row("a", 1)], generation: 4 },
      ],
    );
    const off = subscribeListing(() => {}, e);
    await settle();
    expect(keys(await readListingOnce({ fresh: true }))).toEqual(["b", "a"]);
    expect(e.readCount()).toBe(2);
    off();
  });
});

describe("dropListingKeys", () => {
  test("takes the row off the held listing and announces it as gone", async () => {
    const e = env([], [{ tasks: [row("a"), row("b")] }]);
    const gone: string[][] = [];
    const offGone = onGone((keys) => gone.push(keys));
    const seen: ListingEvent[] = [];
    const off = subscribeListing((ev) => seen.push(ev), e);
    await settle();

    dropListingKeys(["a"]);
    const last = seen[seen.length - 1];
    expect(last.rows.map((t) => t.key)).toEqual(["b"]);
    // Announced as the long-poll would have announced it, so the cleanup behind
    // a vanished draft runs whoever pressed the button.
    expect(last.delta).toEqual({ rows: [], gone: ["a"] });
    expect(gone[gone.length - 1]).toEqual(["a"]);
    expect(readListing()?.map((t) => t.key)).toEqual(["b"]);
    off();
    offGone();
  });

  test("a key nothing is holding still reaches onGone, and repaints nobody", async () => {
    const e = env([], [{ tasks: [row("a")] }]);
    const gone: string[][] = [];
    const offGone = onGone((keys) => gone.push(keys));
    const seen: ListingEvent[] = [];
    const off = subscribeListing((ev) => seen.push(ev), e);
    await settle();
    const painted = seen.length;

    dropListingKeys(["new:/somewhere/else"]);
    expect(gone[gone.length - 1]).toEqual(["new:/somewhere/else"]);
    expect(seen.length).toBe(painted);
    off();
    offGone();
  });

  test("nothing at all for an empty list", async () => {
    const e = env([], [{ tasks: [row("a")] }]);
    const gone: string[][] = [];
    const offGone = onGone((keys) => gone.push(keys));
    const off = subscribeListing(() => {}, e);
    await settle();
    dropListingKeys([]);
    dropListingKeys([""]);
    expect(gone).toEqual([]);
    off();
    offGone();
  });

  test("the drop does NOT age the generation the server's next answer is judged by",
    async () => {
      // A local removal is not news from the server, so a full read that left
      // before it must still land — otherwise the row would be stuck gone until
      // something else moved.
      const e = env([], [{ tasks: [row("a"), row("b")], generation: 5 },
                         { tasks: [row("b")], generation: 5 }]);
      const seen: ListingEvent[] = [];
      const off = subscribeListing((ev) => seen.push(ev), e);
      await settle();
      dropListingKeys(["a"]);
      refreshListing();
      await settle();
      expect(seen[seen.length - 1].rows.map((t) => t.key)).toEqual(["b"]);
      off();
    });
});

describe("onDraftChange", () => {
  // design §3: the change answer now says which DRAFT records moved and to what
  // version, so an open composer or task card adopts another tab's save within a
  // second instead of finding out on its next reload. It replaced App.tsx's
  // `onGone` → `fetchDrafts` → mark-spent loop, which was one whole read of the
  // drafts store per announcement — hundreds a second on a real machine when a
  // server bug kept re-announcing one key (the incident `coalesceLatest` existed
  // for).
  const drafts = (changed: { key: string; version: number }[], gone: string[]) =>
    ({ changed, gone });

  test("carries the server's changed/gone straight through", async () => {
    const e = env(
      [{ generation: 1 },
       { generation: 2, rows: [], gone: [],
         drafts: drafts([{ key: "new:/a/x.py", version: 4 }], ["sess-9"]) }],
      [{ tasks: [], generation: 1 }],
    );
    const seen: Array<[{ key: string; version: number }[], string[]]> = [];
    const offDrafts = onDraftChange((changed, gone) => seen.push([changed, gone]));
    const off = subscribeListing(() => {}, e);
    await settle();
    expect(seen).toEqual([[[{ key: "new:/a/x.py", version: 4 }], ["sess-9"]]]);
    offDrafts();
    off();
  });

  test("…even on an answer whose rows and `gone` are both empty", async () => {
    // A version bump on a record two tabs are open on moves no ROW at all — the
    // listing is unchanged — and the fold below `continue`s past such an answer.
    // So the draft delta is announced first and unconditionally, or a second
    // tab's save would never reach the first one's composer.
    const e = env(
      [{ generation: 1 },
       { generation: 3, rows: [], gone: [],
         drafts: drafts([{ key: "sess-1", version: 8 }], []) }],
      [{ tasks: [], generation: 1 }],
    );
    const seen: string[] = [];
    const offDrafts = onDraftChange((changed) => seen.push(...changed.map((c) => c.key)));
    const off = subscribeListing(() => {}, e);
    await settle();
    expect(seen).toEqual(["sess-1"]);
    offDrafts();
    off();
  });

  test("and says nothing at all when the answer carries no drafts key", async () => {
    // `full: true` answers carry none (contract §3), and so does every older
    // server. Firing an empty event would wake every subscriber for nothing.
    const e = env(
      [{ generation: 1 }, { generation: 4, rows: [], gone: ["sess-2"] }],
      [{ tasks: [], generation: 1 }],
    );
    let fired = 0;
    const offDrafts = onDraftChange(() => { fired += 1; });
    const off = subscribeListing(() => {}, e);
    await settle();
    expect(fired).toBe(0);
    offDrafts();
    off();
  });
});

describe("draftDeltaMoved", () => {
  // The feed's draft channel rides every change answer and names every key
  // that moved, draft or no draft. The rail re-read the whole listing on each
  // announcement: the machine's listing again on every beat of every running
  // chat, in every window. Only a draft that moved asks for a read now.
  const draftRow = (key: string, updated_at: number): Task =>
    ({ ...row(key), draft: { preview: "words", updated_at } }) as Task;

  test("a key that moved and has no draft is noise, every time", () => {
    rememberListing([row("sess-1")]);
    expect(draftDeltaMoved([], ["sess-1", "pending:e1"], false)).toBe(false);
    expect(draftDeltaMoved([], ["sess-1"], false)).toBe(false);
  });

  test("a version not heard before moves; the same one again does not", () => {
    expect(draftDeltaMoved([{ key: "sess-1", version: 3 }], [], false)).toBe(true);
    expect(draftDeltaMoved([{ key: "sess-1", version: 3 }], ["sess-2"], false)).toBe(false);
    expect(draftDeltaMoved([{ key: "sess-1", version: 4 }], [], false)).toBe(true);
  });

  test("gone moves once for a key a version was heard for", () => {
    draftDeltaMoved([{ key: "sess-1", version: 3 }], [], false);
    expect(draftDeltaMoved([], ["sess-1"], false)).toBe(true);
    expect(draftDeltaMoved([], ["sess-1"], false)).toBe(false);
  });

  test("gone for a row still wearing a draft asks once per draft stamp", () => {
    rememberListing([draftRow("sess-1", 100)]);
    expect(draftDeltaMoved([], ["sess-1"], false)).toBe(true);
    // The re-read came back wearing the same draft (a bound card's): not again.
    expect(draftDeltaMoved([], ["sess-1"], false)).toBe(false);
    rememberListing([draftRow("sess-1", 200)]);
    expect(draftDeltaMoved([], ["sess-1"], false)).toBe(true);
    // The draft left the row: the key is plain noise from here on.
    rememberListing([row("sess-1")]);
    expect(draftDeltaMoved([], ["sess-1"], false)).toBe(false);
  });

  test("this document's own delete always moves", () => {
    expect(draftDeltaMoved([], ["sess-1"], true)).toBe(true);
  });

  test("the rail's rule: a running chat's beats cost no read, a saved draft costs one", async () => {
    const beat = (generation: number, drafts: unknown, gone: string[] = []) =>
      ({ generation, rows: [row("sess-1", generation)], gone, drafts });
    const e = env(
      [{ generation: 1 },
       beat(2, { changed: [], gone: ["sess-1"] }),
       beat(3, { changed: [], gone: ["pending:e1", "sess-1"] }, ["pending:e1"]),
       beat(4, { changed: [{ key: "sess-1", version: 1 }], gone: [] }),
       beat(5, { changed: [{ key: "sess-1", version: 1 }], gone: [] })],
      [{ tasks: [row("sess-1")], generation: 1 }],
    );
    const offDrafts = onDraftChange((changed, gone, certain) => {
      if (draftDeltaMoved(changed, gone, certain)) refreshListing();
    });
    const off = subscribeListing(() => {}, e);
    for (let i = 0; i < 6; i++) await settle();
    // Every answer was taken…
    expect(e.urls.length).toBe(6);
    // …for the first read, and one for the draft saved at generation 4. Each
    // answer rang the draft channel: re-reading on every ring was five.
    expect(e.readCount()).toBe(2);
    offDrafts();
    off();
  });
});

// ---- the queue's rekey is a fold, not a delete and an insert -----------------
// A message waiting in a folder's line is `pending:<entry>`; the beat it is
// dispatched the listing files it under its session and the fast lane sends the
// session row plus the pending key flagged `gone` in ONE payload
// (routers/tasks.py `_rekeyed_pendings`). Folded with the flag up, that is one
// row changing state — never a frame with both, never a frame with neither.

describe("a dispatched queue row through the feed", () => {
  const waiting = (): Task =>
    ({
      key: "pending:e4",
      task_id: "TASK-052",
      project: "/proj",
      session_id: "",
      status: "queued",
      last_active: 30,
    }) as Task;
  const running = (): Task =>
    ({
      key: "sess-4",
      task_id: "TASK-052",
      project: "/proj",
      session_id: "sess-4",
      status: "in_progress",
      last_active: 35,
    }) as Task;

  /** The flag is MODULE state on `apps/claude/feature-flag` and outlives every
   *  test in this process, so every case here puts it back by hand. */
  const setQueueFlag = async (on: boolean) => {
    const { applyQueueFlagBroadcast, QUEUE_FLAG_BROADCAST_KEY } = await import(
      "@apps/claude/feature-flag"
    );
    applyQueueFlagBroadcast(QUEUE_FLAG_BROADCAST_KEY, JSON.stringify({ on }));
  };

  test("swaps the waiting row for its run in one paint, flag on", async () => {
    await setQueueFlag(true);
    try {
      const e = env(
        [{ generation: 1 }, { generation: 2, rows: [running()], gone: ["pending:e4"] }],
        [{ tasks: [waiting()], generation: 1 }],
      );
      const seen: ListingEvent[] = [];
      const off = subscribeListing((ev) => seen.push(ev), e);
      await settle();
      off();
      // ONE row for the task, under the session's name, running — and no frame
      // in between held two rows or none.
      for (const ev of seen) {
        expect(ev.rows.filter((t) => t.task_id === "TASK-052").length).toBe(1);
      }
      const last = seen[seen.length - 1];
      expect(last.rows.map((t) => t.key)).toEqual(["sess-4"]);
      expect(last.rows[0].status).toBe("in_progress");
      // The swap rode in one payload, so nothing had to be held and no extra
      // `GET /api/tasks` was spent on it.
      expect(e.readCount()).toBe(1);
    } finally {
      await setQueueFlag(false);
    }
  });

  test("holds the row when only the `gone` half arrives, and re-reads", async () => {
    await setQueueFlag(true);
    try {
      const e = env(
        [{ generation: 1 }, { generation: 2, rows: [], gone: ["pending:e4"] }],
        [{ tasks: [waiting()], generation: 1 }, { tasks: [running()], generation: 2 }],
      );
      const seen: ListingEvent[] = [];
      const off = subscribeListing((ev) => seen.push(ev), e);
      await settle();
      off();
      // No hole: the row stays, painted as the run it has become…
      const held = seen.find((ev) => ev.delta?.gone.includes("pending:e4"));
      expect(held?.rows.map((t) => t.key)).toEqual(["pending:e4"]);
      expect(held?.rows[0].status).toBe("in_progress");
      // …and a claim is not news, so the whole listing is asked for at once
      // rather than waited out on the 20 s floor.
      expect(e.readCount()).toBe(2);
    } finally {
      await setQueueFlag(false);
    }
  });

  test("with the flag off the same payload simply drops the row", async () => {
    const e = env(
      [{ generation: 1 }, { generation: 2, rows: [], gone: ["pending:e4"] }],
      [{ tasks: [waiting()], generation: 1 }],
    );
    const seen: ListingEvent[] = [];
    const off = subscribeListing((ev) => seen.push(ev), e);
    await settle();
    off();
    expect(seen[seen.length - 1].rows).toEqual([]);
    // And nothing was re-read on its account.
    expect(e.readCount()).toBe(1);
  });
});
