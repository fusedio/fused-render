// FilesSearch, DRIVEN: a query is typed, a rank/stat reply lands, the clock
// moves past the debounce. Everything here is a SEQUENCE, which a plain
// function test over `home-search.ts` cannot exercise — the component wires
// the pure helpers there to real state and real timers, and that wiring is
// exactly what sections 2 and 7 of the overhaul touch.
//
// react-test-renderer, the same tool hook-harness.ts uses: no DOM, real React,
// real effects. The Clock/flush pair is reused from there rather than
// re-invented — the same virtual-timer shape a per-query round trip needs.
//
// Deliberately NOT `mock.module("@platform/lib/api", ...)`. That looks like
// the obvious way to control indexRank/statPath, and it is exactly what broke
// CI: `mock.module` replaces the module for the WHOLE bun process — every
// FILE, not just this one — and a real ES module namespace export is frozen
// (confirmed directly: assigning to one throws "Attempted to assign to
// readonly property"), so there is no way to patch just the two functions
// this file needs and leave the rest of the module alone. Registering the
// mock AGAIN with the real module as the factory does not reliably undo it
// either — a module that already imported the mocked version (fs-actions.ts,
// loaded fresh by fs-actions.test.ts AFTER this file's restore had already
// run) still came back with a stale/broken binding, which is what turned
// into a passing-locally, hanging-in-CI 5s timeout in a file this diff never
// touches. The REAL functions here are both thin `getJson`/fetch wrappers, so
// this stubs `globalThis.fetch` instead — a plain, unfrozen global — exactly
// the technique fs-actions.test.ts/fs-clipboard.test.ts already use for the
// same reason.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createElement } from "react";
import type { IndexRankResult, IndexStatus, StatResult } from "@platform/lib/api";
import { Clock } from "@apps/explorer/listing/hook-harness";
import {
  INSTANT_DEBOUNCE_MS,
  PENDING_INDICATOR_MS,
  STALE_CLEAR_MS,
} from "@platform/lib/instant-search";
import { noteIndexLifecycle, resetFsMutations } from "@platform/lib/index-freshness";
import { publishCanvasesFlag } from "@platform/lib/canvases-flag";
import { publishS3IndexFlag } from "@platform/lib/s3-flag";

// --- the module boundary: a fetch stub, not a module mock -------------------
interface RankCall {
  root: string;
  q: string;
  resolve: (data: IndexRankResult) => void;
  /** A wedged/abandoned index read or pool exhaustion — the real
   * `/api/index/rank` sends a 503 for both (`_bounded_index_read`,
   * fused_render/server/routers/index.py); this matches what `indexRank()`
   * actually throws (an HttpError) rather than a network-level rejection. */
  reject: (message: string) => void;
  /** The fetch's own `init.signal` — the SOURCE's AbortController.signal,
   * captured here so a test can prove a request already in flight was
   * actually aborted (rank-starvation-fallback fix), rather than merely
   * superseded by a later reply landing first. */
  signal: AbortSignal | undefined;
}
interface StatCall {
  path: string;
  resolve: (data: StatResult) => void;
  /** A 404, exactly what the real /api/fs/stat sends for a path that does not
   * exist — not a network-level rejection, so this matches what statPath()
   * actually throws (an HttpError) in that case. */
  reject: () => void;
}
const rankCalls: RankCall[] = [];
const statCalls: StatCall[] = [];
/** Every POST /api/index/scan, by URL — the observable trace of the note's
 * "index them now" button actually asking for a scan. */
const scanCalls: string[] = [];
/** Every POST /api/index/scan-folder, by the `path` in its JSON body — the
 * observable trace of the covered-but-empty scan trigger
 * (SPEC-empty-search-scan.md) actually firing, distinct from `scanCalls`
 * above (the button's `/api/index/scan`, a different route entirely). */
const folderScanCalls: string[] = [];
/** How `/api/index/scan-folder` answers the NEXT call, settable per test —
 * mirrors `FolderScanRequest`. A refusal (`why: "refused"`) is a normal,
 * silent reply, not an error. */
let folderScanReply: { started: boolean; why: string } = { started: true, why: "started" };
/** When true, the next `/api/index/scan-folder` call rejects the fetch
 * itself (a network failure), rather than resolving with a refusal body —
 * the other silent-failure shape the trigger must swallow. */
let folderScanThrows = false;
/** Every POST /api/ai and /api/search/files, by URL — the observable trace of
 * a committed AI search actually running (see the reload test below). */
const aiCalls: string[] = [];
const searchFilesCalls: string[] = [];
/** How many times the box told its parent to re-poll the index status — the
 * one thing that turns the parent's idle ten-second beat into a look NOW, so
 * that a scan this box started is not invisible until then. */
let scanRequested = 0;
/** Every `history.pushState(..., url)` the router's `navigate()` makes — the
 * observable trace of a navigation, since `navigate` itself is a frozen ES
 * module export this file cannot spy on (see the file-header comment on why
 * `mock.module` is out) and `window.dispatchEvent`/`history.pushState` are
 * plain stubbed globals same as `fetch` above. */
const navPushes: string[] = [];
/** Every GET /api/remote-index/rank's `q` (the "Fused assets" bucket search),
 * answered at once with `remoteRankReply`. */
const remoteRankCalls: string[] = [];
let remoteRankReply: unknown = { ready: true, hits: [], total: 0, truncated: false };

const realFetch = globalThis.fetch;

/** Every indexRank/statPath call becomes an entry in rankCalls/statCalls,
 * settled only when the test calls `.resolve()`/`.reject()` — the same
 * leading-edge control the old Deferred-based mock gave, without touching
 * the module registry at all. */
function fakeFetch(url: string | URL, init?: RequestInit): Promise<Response> {
  const u = String(url);
  if (u.startsWith("/api/index/rank")) {
    const params = new URL(u, "http://localhost").searchParams;
    return new Promise<Response>((settle) => {
      rankCalls.push({
        root: params.get("root") ?? "",
        q: params.get("q") ?? "",
        resolve: (data) => settle(new Response(JSON.stringify(data), { status: 200 })),
        reject: (message) =>
          settle(new Response(JSON.stringify({ error: message }), { status: 503 })),
        signal: init?.signal ?? undefined,
      });
    });
  }
  if (u.startsWith("/api/remote-index/rank")) {
    remoteRankCalls.push(new URL(u, "http://localhost").searchParams.get("q") ?? "");
    return Promise.resolve(new Response(JSON.stringify(remoteRankReply), { status: 200 }));
  }
  if (u.startsWith("/api/fs/stat")) {
    const params = new URL(u, "http://localhost").searchParams;
    return new Promise<Response>((settle) => {
      statCalls.push({
        path: params.get("path") ?? "",
        resolve: (data) => settle(new Response(JSON.stringify(data), { status: 200 })),
        reject: () =>
          settle(new Response(JSON.stringify({ error: "no such file" }), { status: 404 })),
      });
    });
  }
  // The "index them now" button's POST. Answered immediately rather than
  // deferred like the two above: the test's interest is that the scan was
  // ASKED FOR, and the note's state after it comes from the status poll
  // (`indexScan`, a prop here), not from this reply.
  if (u.startsWith("/api/index/scan-folder")) {
    const path = (JSON.parse(String(init?.body ?? "{}")) as { path: string }).path;
    // Pushed BEFORE the throw check (code review finding 8): the call was
    // still ATTEMPTED even when the fetch itself is about to reject, and a
    // test asserting the trigger is silent needs to first prove the call
    // happened at all — otherwise "no error" and "never fired" are
    // indistinguishable, which is exactly the bug that let the "thrown
    // fetch is silent" test below pass with the trigger deleted.
    folderScanCalls.push(path);
    if (folderScanThrows) return Promise.reject(new Error("network down"));
    return Promise.resolve(
      new Response(JSON.stringify({ ...folderScanReply, run_id: "r1", root: path }), {
        status: 200,
      }),
    );
  }
  if (u.startsWith("/api/index/scan")) {
    scanCalls.push(u);
    return Promise.resolve(
      new Response(JSON.stringify({ ok: true, run_id: "r1", root: HOME, runs: [] }), {
        status: 200,
      }),
    );
  }
  // The AI search pipeline's two calls (apps/explorer/lib/ai-search.ts):
  // /api/ai (the model's spec reply) and /api/search/files (the engine
  // query it drives). Answered immediately, unlike the deferred rank/stat
  // calls above — the one test that exercises this (the reload-AI-search
  // path, below) cares that the pipeline COMPLETES and RENDERS, not about
  // controlling its leading edge.
  if (u.startsWith("/api/ai")) {
    aiCalls.push(u);
    return Promise.resolve(
      new Response(
        JSON.stringify({
          ok: true,
          result: {
            text: JSON.stringify({
              name_terms: ["report"],
              extensions: [],
              kind: "any",
              modified_after: null,
              modified_before: null,
              min_size_bytes: null,
              max_size_bytes: null,
              path_hints: [],
            }),
          },
        }),
        { status: 200 },
      ),
    );
  }
  if (u.startsWith("/api/search/files")) {
    searchFilesCalls.push(u);
    return Promise.resolve(
      new Response(
        JSON.stringify({
          entries: [{ path: HOME + "/report.csv", is_dir: false, size: 100, mtime: 1 }],
          truncated: false,
        }),
        { status: 200 },
      ),
    );
  }
  throw new Error("FilesHome.render.test.tsx: unexpected fetch " + u);
}

// router.ts reads `location` at MODULE INIT (a legacy /embed/ rewrite), before
// any beforeEach runs — this has to exist before FilesHome (which imports it
// transitively) is ever imported below. It is torn down again in `afterEach`
// (below) exactly like the other globals this file stubs — module-scope
// setup with no matching teardown is what leaked `document` across files the
// first time this file was written (see the afterEach comment).
(globalThis as Record<string, unknown>).location = { pathname: "/explorer", search: "" };

const { FilesSearch, WARM_QUERY } = await import("@apps/explorer/FilesHome");

const HOME = "/Users/me";

const clock = new Clock();

// Every renderer `mount()` creates, so `afterEach` can unmount it
// UNCONDITIONALLY — including when a test's own assertions throw partway
// through and never reach its own `box.unmount()` call. An unmounted-less
// FilesSearch keeps its `subscribeFsMutations`/`subscribeIndexLifecycle`
// listeners registered on those SHARED, module-level Sets
// (platform/lib/index-freshness) for the rest of the process: the next
// unrelated test file to call `noteFsMutation` invokes every listener still
// registered, including this stale one, which is exactly the kind of
// leaked-subscriber failure a "clean" run cannot reproduce locally but CI
// (running every file in one process) can.
const mounted: ReactTestRenderer[] = [];

beforeEach(() => {
  rankCalls.length = 0;
  statCalls.length = 0;
  scanCalls.length = 0;
  folderScanCalls.length = 0;
  folderScanReply = { started: true, why: "started" };
  folderScanThrows = false;
  aiCalls.length = 0;
  searchFilesCalls.length = 0;
  scanRequested = 0;
  navPushes.length = 0;
  remoteRankCalls.length = 0;
  remoteRankReply = { ready: true, hits: [], total: 0, truncated: false };
  globalThis.fetch = fakeFetch as typeof fetch;
  // `indexRescanPending` (platform/lib/index-freshness) reads a module-level
  // `mutatedAt` set by real, non-virtual `Date.now()` — a leaked subscriber
  // isn't the only way that module bites a later file; a PREDECESSOR test
  // (anywhere in the process) that called `noteFsMutation` and never reset
  // leaves this app "still indexing" for up to a real minute, and nothing
  // about mounting/unmounting a component clears it. Reset unconditionally
  // so every test here mounts against a known-idle index, whatever ran
  // before it in CI's single bun process.
  resetFsMutations();
  clock.install();
  // Clock.install() sets up `window`/`location`; the real router module also
  // touches `history` (replaceSearch/navigateUrl) and `document` (the
  // "typing anywhere is typing here" redirect), which nothing here calls
  // directly but which module-level or effect code may still reach for.
  // `navigate()` (router.ts) also fires `window.dispatchEvent(new
  // Event(NAV_EVENT))` — Clock's stubbed `window` has no such method, so
  // anything that reaches `navigate()` (an Enter that commits a resolved
  // address) throws without this.
  (globalThis as unknown as { window: Record<string, unknown> }).window.dispatchEvent = () => true;
  (globalThis as Record<string, unknown>).history = {
    state: null,
    replaceState: () => {},
    pushState: (_state: unknown, _title: string, url?: string | URL | null) => {
      if (url) navPushes.push(String(url));
    },
  };
  (globalThis as Record<string, unknown>).document = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
});
afterEach(() => {
  while (mounted.length) {
    const renderer = mounted.pop()!;
    act(() => renderer.unmount());
  }
  globalThis.fetch = realFetch;
  clock.restore();
  delete (globalThis as Record<string, unknown>).history;
  delete (globalThis as Record<string, unknown>).document;
  resetFsMutations();
});

/** Run `fn` inside `act` and let any microtasks it releases settle.
 *
 * Also strips any `indexRank(WARM_QUERY)` call the mount effect's idle
 * warm-up fired during this flush — see the note on `WARM_QUERY` above and
 * on `type()` below for why it exists at all. Done HERE, not only inside
 * `type()`: at `INSTANT_DEBOUNCE_MS` (200) the warm's own
 * `window.setTimeout(cb, 300)` fallback no longer lands on the exact same
 * tick as the first debounce, so which `clock.advance` call crosses 300ms
 * moved — it can now be a LATER, unrelated advance a test makes for its own
 * reasons (a follow-up keystroke, running past a staleness deadline) rather
 * than always the first one. Stripping in the one place every clock-advancing
 * call already funnels through keeps every test's `rankCalls` clean of this
 * noise regardless of exactly when it fires. */
async function flush(fn: () => void = () => {}): Promise<void> {
  await act(async () => {
    fn();
    await Promise.resolve();
    await Promise.resolve();
  });
  const warm = rankCalls.findIndex((c) => c.q === WARM_QUERY);
  if (warm !== -1) rankCalls.splice(warm, 1);
}

/** The shared status poll's reading, as the page's own `useIndexStatus` would
 * hand it down. Null (the default) is "no poll answer yet", which is what
 * every test that does not care about scan state wants. */
function scanStatus(over: Partial<IndexStatus> = {}): IndexStatus {
  return {
    scanning: false,
    has_index: false,
    files_indexed: 0,
    last_completed_at: null,
    running: false,
    run_id: null,
    root: HOME,
    phase: "",
    dirs: 0,
    files: 0,
    reused: 0,
    error: null,
    ...over,
  };
}

function mount(
  indexScan: IndexStatus | null = null,
  initialQuery = "",
): {
  renderer: ReactTestRenderer;
  input: () => any;
  /** Hand down a fresh poll reading, the way the parent's re-render would. */
  poll: (next: IndexStatus | null) => void;
  unmount: () => void;
} {
  let renderer!: ReactTestRenderer;
  const element = (scan: IndexStatus | null) =>
    createElement(FilesSearch, {
      home: HOME,
      initialQuery,
      indexScan: scan,
      onActiveChange: () => {},
      onScanRequested: () => {
        scanRequested += 1;
      },
    });
  act(() => {
    renderer = create(element(indexScan));
  });
  // Tracked for the unconditional afterEach sweep (above) — removed here on a
  // NORMAL unmount so that sweep does not try to unmount an already-unmounted
  // renderer for every test that reaches its own cleanup.
  mounted.push(renderer);
  return {
    renderer,
    input: () => renderer.root.findByProps({ className: "files-search-input" }),
    poll: (next: IndexStatus | null) => act(() => renderer.update(element(next))),
    // Unmount INSIDE act(): effect cleanups (the pending timers, the
    // document listener) must run in the same batched world the rest of the
    // test drives, or React can warn about — or in practice mis-schedule —
    // work outside act().
    unmount: () => {
      const i = mounted.indexOf(renderer);
      if (i !== -1) mounted.splice(i, 1);
      act(() => renderer.unmount());
    },
  };
}

// `instant-search` dropped the leading-edge throttle (`searchDelay`) for a
// plain trailing debounce: every keystroke now waits `INSTANT_DEBOUNCE_MS`
// before firing, including the first one after a mount, so this helper — the
// one every test types through — advances the fake clock past that wait
// itself. Tests exercising a BURST instead dispatch the follow-up keystrokes
// directly through `box.input().props.onChange` and advance the clock
// themselves, same as before.
async function type(box: { input: () => any }, value: string): Promise<void> {
  await flush(() => box.input().props.onChange({ target: { value } }));
  await flush(() => clock.advance(INSTANT_DEBOUNCE_MS));
  // `flush` itself strips any `indexRank(WARM_QUERY)` the mount effect's idle
  // warm-up fired during either of the two flushes above — see its own
  // comment for why that lives there now rather than only here.
}

/** Elements carrying `cls` among possibly several space-separated classes —
 * `findAllByProps` does exact string equality, which a compound className
 * (e.g. "fh-result-icon fh-ai-glyph") never satisfies. */
function findByClass(box: { renderer: ReactTestRenderer }, cls: string): unknown[] {
  return box.renderer.root.findAll(
    (n) =>
      typeof n.props?.className === "string" && n.props.className.split(" ").includes(cls),
  );
}

function answer(over: Partial<IndexRankResult> = {}): IndexRankResult {
  return {
    covered: true,
    reason: "",
    hits: [],
    truncated: false,
    total: 0,
    base: HOME,
    mode: "substring",
    pattern: "",
    ...over,
  };
}

const hit = (rel: string) => ({ rel, is_dir: false, size: 1, mtime: 1 });

/** The result note's flattened text, kbd/span children included. */
function noteText(box: { renderer: ReactTestRenderer }): string {
  const node = box.renderer.root.findByProps({ className: "fh-result-note" });
  const walk = (n: unknown): string => {
    if (typeof n === "string") return n;
    if (Array.isArray(n)) return n.map(walk).join("");
    if (n && typeof n === "object" && "children" in (n as Record<string, unknown>)) {
      return walk((n as { children: unknown }).children);
    }
    return "";
  };
  return walk(node);
}

describe("MIN_QUERY_CHARS: nothing is asked below it", () => {
  test("one character issues no indexRank", async () => {
    const box = mount();
    await type(box, "a");
    // The idle warm on mount fires its own indexRank(WARM_QUERY); give it a
    // beat to land so it cannot be mistaken for a query-driven call.
    expect(rankCalls.filter((c) => c.q === "a")).toHaveLength(0);
    box.unmount();
  });

  test("two characters ask, past the debounce", async () => {
    const box = mount();
    await type(box, "ab");
    expect(rankCalls.filter((c) => c.q === "ab")).toHaveLength(1);
    box.unmount();
  });

  test("the FIRST keystroke after a mount does not fire before the debounce elapses", async () => {
    // Pins the change away from the old leading-edge throttle: `searchDelay`
    // used to return 0 for exactly this case (nothing issued yet, so the
    // first keystroke fired immediately) — the shortest, broadest, most
    // expensive query of any run was the one guaranteed no delay at all.
    // Every request is now a plain trailing debounce, first one included.
    const box = mount();
    await flush(() => box.input().props.onChange({ target: { value: "ab" } }));
    expect(rankCalls.filter((c) => c.q === "ab")).toHaveLength(0);
    await flush(() => clock.advance(INSTANT_DEBOUNCE_MS));
    expect(rankCalls.filter((c) => c.q === "ab")).toHaveLength(1);
    box.unmount();
  });

  test('the note reads "Keep typing…" under the threshold', async () => {
    const box = mount();
    await type(box, "a");
    const note = box.renderer.root.findByProps({ className: "fh-result-note" });
    expect(note.children.join("")).toContain("Keep typing");
    box.unmount();
  });

  test("no result list (and so no AI row) renders under the threshold", async () => {
    const box = mount();
    await type(box, "a");
    expect(box.renderer.root.findAllByProps({ id: "fh-result-list" })).toHaveLength(0);
    box.unmount();
  });
});

describe("stale rows: narrow first, clear only if narrowing empties out", () => {
  test("an extending query narrows the held rows with no round trip, and survives the deadline", async () => {
    const box = mount();
    await type(box, "form");
    await flush(() => rankCalls[0].resolve(
      answer({ hits: [hit("formula.txt"), hit("format.md")], total: 2 })));

    // Extend the query; the second request is left hanging. `flush` strips
    // any idle warm-up call (`indexRank(WARM_QUERY)`) this advance happens
    // to cross, so the exact margin here no longer matters for that reason —
    // exactly the debounce is still the right amount to advance, just for its
    // own sake (past the trailing debounce, no further).
    await flush(() => box.input().props.onChange({ target: { value: "forma" } }));
    await flush(() => clock.advance(INSTANT_DEBOUNCE_MS)); // past the trailing debounce
    expect(rankCalls).toHaveLength(2);
    expect(box.renderer.root.findAllByProps({ className: "fh-result-name" }).length)
      .toBeGreaterThan(0); // narrowed rows are on screen already, no round trip needed

    // Run the clock well past the staleness deadline: narrowing left rows, so
    // they must NOT be thrown away.
    await flush(() => clock.advance(1_000));
    expect(box.renderer.root.findAllByProps({ className: "fh-result-name" }).length)
      .toBeGreaterThan(0);
    box.unmount();
  });

  test("an unrelated query narrows to nothing: the note holds the last settled count instead of flashing \"Searching…\"", async () => {
    const box = mount();
    await type(box, "form");
    await flush(() => rankCalls[0].resolve(
      answer({ hits: [hit("formula.txt"), hit("format.md")], total: 2 })));
    expect(noteText(box)).not.toContain("Searching");
    expect(noteText(box)).toContain("2 matches");

    // A paste-over: nothing held matches this at all, so `hits` narrows to
    // empty — but the note reads from the last SETTLED answer (`noteAnswer`,
    // home-search.ts), not from `hits`, so it keeps reading the held count
    // (now with a "+", since `behind` says more could be out there for this
    // query than the held answer ever had a chance to include) rather than
    // reverting to "Searching…" for a query that has not actually failed to
    // find anything yet.
    // Exactly the debounce (see the identical note in the test above).
    await flush(() => box.input().props.onChange({ target: { value: "zzzqqq" } }));
    await flush(() => clock.advance(INSTANT_DEBOUNCE_MS));
    expect(rankCalls).toHaveLength(2);

    // Before the deadline: the held note is unchanged but for that "+".
    expect(noteText(box)).toContain("2+ matches");
    // The rows themselves are still `behind` (dimmed): the held answer is
    // for "form", not yet given up on.
    expect(box.renderer.root.findByProps({ id: "fh-result-list" }).props.className)
      .toContain("is-stale");

    await flush(() => clock.advance(STALE_CLEAR_MS + 50));
    // Past the deadline `answer` itself drops to null, so `behind` (which
    // reads `answer`, not the held note) goes false along with the dimming —
    // the "+" drops with it — but the count keeps reading the held total:
    // `noteAnswer` only ever changes when a query actually settles, and
    // nothing has for "zzzqqq" yet.
    expect(noteText(box)).toContain("2 matches");
    expect(box.renderer.root.findByProps({ id: "fh-result-list" }).props.className)
      .not.toContain("is-stale");
    box.unmount();
  });

  test("the count note holds the last settled total while rows narrow underneath it", async () => {
    const box = mount();
    await type(box, "form");
    // A broad first answer: the note claims 137 matches.
    await flush(() => rankCalls[0].resolve(
      answer({
        hits: [hit("formula.txt"), hit("format.md"), hit("formal.doc")],
        total: 137,
        truncated: true,
      }),
    ));
    expect(noteText(box)).toContain("137");

    // Extend to a query only ONE of the three held hits still matches
    // ("formula.txt" — the others lack a "u"). The second request is left
    // hanging, so this is all narrowing, no round trip.
    await flush(() => box.input().props.onChange({ target: { value: "formu" } }));
    await flush(() => clock.advance(INSTANT_DEBOUNCE_MS));
    // Only the file row with an href is a FILE hit — the AI row also carries
    // `.fh-result-name` (its "Search with AI" label), so counting that class
    // alone would double-count it. The rows on screen DO narrow with the
    // query (`narrowAnswer`) — it is only the count note that holds still.
    expect(box.renderer.root.findAll((n) => typeof n.props?.href === "string")).toHaveLength(1);
    // The note reads the last SETTLED answer (`noteAnswer`), not the
    // narrowed row count, so it keeps reporting 137 rather than rewriting
    // itself to a number that describes a search that was never sent for
    // "formu" at all — the dimmed rows already say this is stale.
    expect(noteText(box)).toContain("137");
    box.unmount();
  });

  test("typing a second query never flips the note to \"Searching…\" once a count has been shown", async () => {
    const box = mount();
    await type(box, "form");
    await flush(() => rankCalls[0].resolve(
      answer({ hits: [hit("formula.txt"), hit("format.md")], total: 2 })));
    expect(noteText(box)).toContain("2 matches");

    // Every keystroke of a second query, with the round trip left hanging —
    // at no point should the note revert to "Searching…": that number is
    // the last thing settled, and it stays on screen until a new one lands.
    for (const value of ["forma", "formal", "formal "]) {
      await flush(() => box.input().props.onChange({ target: { value } }));
      await flush(() => clock.advance(INSTANT_DEBOUNCE_MS));
      expect(noteText(box)).not.toBe("Searching…");
    }
    box.unmount();
  });
});

describe("aborting a superseded request (rank-starvation fallback fix)", () => {
  // The bug: the abort used to live only inside the debounced `run`
  // closure. During a sustained typing burst (each keystroke's gap under
  // INSTANT_DEBOUNCE_MS) `run` for the newer query never fires until the
  // burst pauses, so the request already in flight kept running -- holding
  // an interactive-lane permit and DuckDB threads -- for the whole burst
  // instead of being cancelled at the first keystroke past it. The fix
  // aborts at scheduling time (the effect body), before the debounce timer
  // for the new query is even armed.
  test("a keystroke mid-burst aborts the request already in flight before its own debounce elapses", async () => {
    const box = mount();
    await type(box, "readme");
    const first = rankCalls[0];
    expect(first.signal?.aborted).toBe(false);

    // A follow-up keystroke that resets the debounce -- `run` for
    // "readmex" has NOT fired yet at the point of the assertion below.
    await flush(() => box.input().props.onChange({ target: { value: "readmex" } }));
    clock.advance(INSTANT_DEBOUNCE_MS / 2);

    expect(rankCalls.filter((c) => c.q === "readmex")).toHaveLength(0); // not fired yet
    expect(first.signal?.aborted).toBe(true); // but the stale one is already cut loose
    box.unmount();
  });
});

describe("the latency readout", () => {
  test("reports the round-trip time next to the count", async () => {
    const box = mount();
    await type(box, "readme");
    clock.advance(87);
    await flush(() => rankCalls[0].resolve(answer({ hits: [hit("readme.md")], total: 1 })));
    expect(noteText(box)).toContain("87 ms");
    box.unmount();
  });

  test("a memoised answer (backspace) keeps the elapsed time it was measured with", async () => {
    const box = mount();
    await type(box, "readme");
    clock.advance(120);
    await flush(() => rankCalls[0].resolve(answer({ hits: [hit("readme.md")], total: 1 })));
    expect(noteText(box)).toContain("120 ms");

    // Extend, then backspace back to the memoised query — no new round trip,
    // so the readout must still read the original measurement, not ~0ms.
    await flush(() => box.input().props.onChange({ target: { value: "readmex" } }));
    await flush(() => box.input().props.onChange({ target: { value: "readme" } }));
    expect(rankCalls.filter((c) => c.q === "readme")).toHaveLength(1); // no re-ask
    expect(noteText(box)).toContain("120 ms");
    box.unmount();
  });
});

describe("the slow-search console warning", () => {
  let warnCalls: unknown[][] = [];
  const realWarn = console.warn;

  beforeEach(() => {
    warnCalls = [];
    console.warn = (...args: unknown[]) => {
      warnCalls.push(args);
    };
  });
  afterEach(() => {
    console.warn = realWarn;
  });

  test("a fast response does not warn", async () => {
    const box = mount();
    await type(box, "readme");
    clock.advance(87);
    await flush(() => rankCalls[0].resolve(answer({ hits: [hit("readme.md")], total: 1 })));
    expect(warnCalls).toHaveLength(0);
    box.unmount();
  });

  test("a >=2s response warns with the client/server timing breakdown", async () => {
    const box = mount();
    await type(box, "readme");
    // Realistic server timing: the server rounds to 1 decimal place, so
    // these are never whole integers in production — a fixture that used
    // whole numbers here would not have caught the float-noise bug the gap
    // computation (`elapsedMs - timing.total_ms`) had (see DECISIONS.md).
    await flush(() => clock.advance(2100));
    await flush(() => rankCalls[0].resolve(answer({
      hits: [hit("readme.md")], total: 1,
      timing: { total_ms: 1600.1, lane_wait_ms: 50.3, worker_ms: 1549.8 },
    })));
    expect(warnCalls).toHaveLength(1);
    const msg = String(warnCalls[0][0]);
    expect(msg).toContain("readme");
    expect(msg).toContain("2100"); // client-measured elapsed
    expect(msg).toContain("1600.1"); // server total_ms
    expect(msg).toContain("50.3"); // lane_wait_ms
    expect(msg).toContain("1549.8"); // worker_ms
    expect(msg).toContain("499.9"); // unaccounted gap: 2100 - 1600.1
    // The line must never carry raw float-subtraction noise (e.g.
    // `399.9000000000001`) — every number in it is at most 1 decimal place.
    expect(msg).not.toMatch(/\d\.\d{2,}/);
    box.unmount();
  });

  test("a >=2s response with timing absent warns without NaN", async () => {
    const box = mount();
    await type(box, "readme");
    await flush(() => clock.advance(2500));
    await flush(() => rankCalls[0].resolve(answer({ hits: [hit("readme.md")], total: 1 })));
    expect(warnCalls).toHaveLength(1);
    const msg = String(warnCalls[0][0]);
    expect(msg).not.toContain("NaN");
    expect(msg).toContain("2500");
    expect(msg.toLowerCase()).toContain("unavailable");
    box.unmount();
  });

  test("an aborted request never warns even past the threshold", async () => {
    const box = mount();
    await type(box, "readme");
    await flush(() => clock.advance(2500));
    // Supersede with a new keystroke: the next debounce's `run()` aborts the
    // first controller before this resolve() lands on it.
    await flush(() => box.input().props.onChange({ target: { value: "readmex" } }));
    await flush(() => clock.advance(INSTANT_DEBOUNCE_MS));
    await flush(() => rankCalls[0].resolve(answer({ hits: [hit("readme.md")], total: 1 })));
    expect(warnCalls).toHaveLength(0);
    box.unmount();
  });

  test("a rejected request past the threshold warns with the error text", async () => {
    const box = mount();
    await type(box, "readme");
    await flush(() => clock.advance(2500));
    await flush(() => rankCalls[0].reject("index unavailable: 503"));
    expect(warnCalls).toHaveLength(1);
    const msg = String(warnCalls[0][0]);
    expect(msg).toContain("readme");
    expect(msg).toContain("2500");
    expect(msg).toContain("index unavailable: 503");
    // Must be tellable apart from the success-path line at a glance.
    expect(msg.toUpperCase()).toContain("FAILED");
    box.unmount();
  });

  test("an aborted rejection never warns even past the threshold", async () => {
    const box = mount();
    await type(box, "readme");
    await flush(() => clock.advance(2500));
    // Supersede with a new keystroke: the next debounce's `run()` aborts the
    // first controller before this reject() lands on it — same shape as the
    // success-path "an aborted request never warns" test above, but on the
    // reject branch: `ctl.signal.aborted` is checked before `err.name`, so
    // this must never warn regardless of what the settled error looks like.
    await flush(() => box.input().props.onChange({ target: { value: "readmex" } }));
    await flush(() => clock.advance(INSTANT_DEBOUNCE_MS));
    await flush(() => rankCalls[0].reject("superseded"));
    expect(warnCalls).toHaveLength(0);
    box.unmount();
  });
});

describe("a query that is really an address (section 7)", () => {
  test("a resolving absolute path issues an indexRank alongside the stat, and offers no AI row", async () => {
    const box = mount();
    await type(box, "/tmp/report.csv");
    // Search runs ALONGSIDE the open row rather than instead of it — one
    // rank request goes out for the address-shaped query same as any other.
    expect(rankCalls.map((c) => c.q)).toEqual(["/tmp/report.csv"]);
    expect(statCalls.map((c) => c.path)).toEqual(["/tmp/report.csv"]);

    await flush(() => rankCalls[0].resolve(answer({ hits: [], total: 0 })));
    await flush(() => statCalls[0].resolve({
      path: "/tmp/report.csv", name: "report.csv", is_dir: false, size: 1, mtime: 1, templates: [],
    }));
    // The Open row renders; there is still no AI row for a resolved address.
    expect(findByClass(box, "fh-ai-glyph")).toHaveLength(0);
    expect(box.renderer.root.findAllByProps({ id: "fh-row-0" }).length).toBeGreaterThan(0);
    box.unmount();
  });

  test("suppresses the AI row even while the stat is still in flight", async () => {
    const box = mount();
    await type(box, "/tmp/still-checking");
    expect(findByClass(box, "fh-ai-glyph")).toHaveLength(0);
    box.unmount();
  });

  test("the note holds the previous settled count, dimmed, while a rank request for an address-shaped query is in flight", async () => {
    const box = mount();
    // A normal query first, so a stale answer with a real count exists to
    // fall back to.
    await type(box, "readme");
    await flush(() => rankCalls[0].resolve(
      answer({ hits: [hit("readme.md")], total: 137, truncated: true })));
    expect(noteText(box)).toContain("137");

    // Paste a path over it: search still runs for it (alongside the open
    // row, once the stat resolves), so this is exactly the same in-flight
    // staleness every other query goes through — the held count stays on
    // screen, dimmed, until the new answer lands.
    await flush(() => box.input().props.onChange({ target: { value: "/tmp/report.csv" } }));
    await flush(() => clock.advance(INSTANT_DEBOUNCE_MS));
    expect(statCalls).toHaveLength(1);
    expect(rankCalls).toHaveLength(2);
    expect(noteText(box)).toContain("137");
    expect(box.renderer.root.findByProps({ id: "fh-result-list" }).props.className)
      .toContain("is-stale");

    // The staleness deadline is the same `pending`-gated one every query
    // uses now — nothing address-specific holds it open or shortens it.
    await flush(() => clock.advance(STALE_CLEAR_MS + 50));
    expect(box.renderer.root.findByProps({ id: "fh-result-list" }).props.className)
      .not.toContain("is-stale");
    box.unmount();
  });

  test("suppresses the AI row even when the address does not resolve", async () => {
    const box = mount();
    await type(box, "/tmp/does-not-exist");
    expect(rankCalls.map((c) => c.q)).toEqual(["/tmp/does-not-exist"]);
    await flush(() => statCalls[0].reject());
    // Falls back to being a normal search once the stat says "missing" (7d)
    // — but still no AI row (7e), and no SECOND rank request: the query text
    // itself never changed, only what it means.
    expect(rankCalls.map((c) => c.q)).toEqual(["/tmp/does-not-exist"]);
    expect(findByClass(box, "fh-ai-glyph")).toHaveLength(0);
    box.unmount();
  });

  test("a plain query still gets its AI row back", async () => {
    const box = mount();
    await type(box, "readme");
    expect(findByClass(box, "fh-ai-glyph").length).toBeGreaterThan(0);
    box.unmount();
  });
});

function pressEnter(box: { input: () => any }): Promise<void> {
  return flush(() =>
    box.input().props.onKeyDown({ key: "Enter", preventDefault: () => {} }),
  );
}

describe("Enter while a pasted path's stat is still resolving (section 7 paste-and-go)", () => {
  // `submitRow` has nothing to commit here: `suppressRank` holds ranking
  // back (no rank request, no file rows), `showOpenRow` is false (the stat
  // hasn't answered yet) and the AI row is suppressed too (`address !==
  // null`). `awaitingCommit` is what makes Enter in this exact window commit
  // once the stat resolves instead of being a silent no-op — precisely the
  // paste-and-go gesture the address feature exists for.
  test("commits the address once the in-flight stat resolves", async () => {
    const box = mount();
    await type(box, "/tmp/report.csv");
    expect(statCalls).toHaveLength(1);
    await pressEnter(box);
    expect(navPushes).toHaveLength(0); // nothing yet — the stat is still out
    await flush(() =>
      statCalls[0].resolve({
        path: "/tmp/report.csv", name: "report.csv", is_dir: false, size: 1, mtime: 1, templates: [],
      }),
    );
    expect(navPushes.some((u) => u.includes("report.csv"))).toBe(true);
    box.unmount();
  });

  test("does NOT navigate when the stat resolves to missing", async () => {
    const box = mount();
    await type(box, "/tmp/does-not-exist");
    await pressEnter(box);
    await flush(() => statCalls[0].reject());
    expect(navPushes).toHaveLength(0);
    box.unmount();
  });

  test("a superseded stat (aborted by a newer keystroke) still does not navigate", async () => {
    const box = mount();
    await type(box, "/tmp/report.csv");
    await pressEnter(box);
    // Edit the query before the stat comes back — the pending commit must
    // not fire for an address the user has since typed past.
    await flush(() => box.input().props.onChange({ target: { value: "/tmp/other.csv" } }));
    await flush(() =>
      statCalls[0].resolve({
        path: "/tmp/report.csv", name: "report.csv", is_dir: false, size: 1, mtime: 1, templates: [],
      }),
    );
    expect(navPushes).toHaveLength(0);
    box.unmount();
  });

  test("paste-and-Enter over a held answer still navigates once the debounced stat resolves", async () => {
    // Paste-and-go over an EXISTING search (not an empty box, the shape every
    // other test in this describe block starts from): a held rank answer is
    // on screen, the paste makes the query address-shaped, and Enter is
    // pressed once the address stat has actually been issued (D706:
    // `addr.status === "checking"`, not the keystroke, is what the deadline
    // effect now tracks). `awaitingCommit` has to survive the round trip and still
    // commit once the stat lands.
    const box = mount();
    await type(box, "readme");
    await flush(() => rankCalls[0].resolve(
      answer({ hits: [hit("readme.md")], total: 137 })));

    await flush(() => box.input().props.onChange({ target: { value: "/tmp/report.csv" } }));
    await flush(() => clock.advance(INSTANT_DEBOUNCE_MS)); // the stat is now issued
    expect(statCalls).toHaveLength(1);
    await pressEnter(box);
    await flush(() =>
      statCalls[0].resolve({
        path: "/tmp/report.csv", name: "report.csv", is_dir: false, size: 1, mtime: 1, templates: [],
      }),
    );
    expect(navPushes.some((u) => u.includes("report.csv"))).toBe(true);
    box.unmount();
  });
});

/** Whether the AI row's `<kbd>↵</kbd>` Enter-affordance is on screen. Scoped
 * to `.fh-ai-hint` specifically — the page has other `<kbd>`s (the open-row
 * hint, the "↑↓ to pick" caption) that a bare `n.type === "kbd"` search would
 * also match. */
function hasAiEnterHint(box: { renderer: ReactTestRenderer }): boolean {
  const hint = box.renderer.root.findByProps({ className: "fh-ai-hint" });
  return hint.findAll((n) => n.type === "kbd").length > 0;
}

function pressArrow(box: { input: () => any }, dir: "down" | "up"): Promise<void> {
  return flush(() =>
    box.input().props.onKeyDown({
      key: dir === "down" ? "ArrowDown" : "ArrowUp",
      preventDefault: () => {},
    }),
  );
}

describe("the AI row's ↵ hint only claims Enter when Enter runs it", () => {
  // The badge is the strongest affordance in the row; it used to render
  // unconditionally whenever the row wasn't `running`, including while the
  // top FILE hit — not the AI row — was what Enter would actually commit.
  test("absent with file hits showing and the AI row not highlighted", async () => {
    const box = mount();
    await type(box, "readme");
    await flush(() =>
      rankCalls[0].resolve(answer({ hits: [hit("readme.md")], total: 1 })),
    );
    // The top file row pre-selects (the highlight fix); the AI row is on
    // screen but not the active one, so its Enter hint must not be.
    expect(hasAiEnterHint(box)).toBe(false);
    box.unmount();
  });

  test("appears once the highlight reaches the AI row", async () => {
    const box = mount();
    await type(box, "readme");
    await flush(() =>
      rankCalls[0].resolve(answer({ hits: [hit("readme.md")], total: 1 })),
    );
    expect(hasAiEnterHint(box)).toBe(false);
    await pressArrow(box, "down"); // file row 0 -> the AI row (a one-hit list)
    expect(hasAiEnterHint(box)).toBe(true);
    box.unmount();
  });

  test("present in the settled-zero-hit case, where the AI row pre-selects", async () => {
    const box = mount();
    await type(box, "zzzqqqnomatch");
    await flush(() => rankCalls[0].resolve(answer({ hits: [], total: 0 })));
    // No file hits and settled: activeRow pre-selects the AI row unprompted,
    // so its hint should already show without pressing a key.
    expect(hasAiEnterHint(box)).toBe(true);
    box.unmount();
  });
});

describe("the AI row's sticky positioning is on the LIST ITEM, not the button inside it", () => {
  // `position: sticky` is constrained to its element's containing block —
  // here the <li>, whose content box is exactly the <button>'s height once
  // the class carrying `position: sticky; bottom: 0` sits on the button
  // instead: the offset range is zero and the row never actually detaches,
  // scrolling out of view underneath the fold like any other row (silently
  // undoing the whole point of HOME_RESULT_CAP=20 plus a scrolling
  // `.fh-results` — see home-search.ts's own comment on why the cap is safe
  // only because this row is reachable without scrolling). preferences.css
  // must carry `.fh-ai-row`'s sticky/background/border-top rules on the
  // <li>, not the <button>.
  test("the fh-ai-row class is on the <li>, not the <button>", async () => {
    const box = mount();
    await type(box, "zzzqqqnomatch");
    await flush(() => rankCalls[0].resolve(answer({ hits: [], total: 0 })));
    const carriers = box.renderer.root.findAll(
      (n) =>
        typeof n.props?.className === "string" &&
        n.props.className.split(" ").includes("fh-ai-row"),
    );
    expect(carriers.length).toBeGreaterThan(0);
    for (const n of carriers) expect(n.type).toBe("li");
    box.unmount();
  });
});

// An uncovered root with nothing scanning used to render the same "still
// building" note as a live scan. Nothing on this page ever asks for a scan
// (that is the in-folder box's `requestFolderScan`) and the startup scheduler
// runs once per boot, so that note promised a build that had already failed,
// been refused, or been debounce-skipped — for as long as the user was
// willing to wait, which in the report that prompted this was twenty minutes.
describe("an uncovered index with no scan running offers the scan", () => {
  const uncovered = { covered: false, reason: "uncovered" as const, hits: [], total: 0 };

  test("says the files are not indexed rather than that something is coming", async () => {
    // The message lives in the .fh-index-cta callout, and there only: the
    // note renders nothing for `buildable`, so it cannot say it twice.
    const box = mount(scanStatus({ scanning: false }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer(uncovered)));
    expect(findByClass(box, "fh-index-cta-text")).toHaveLength(1);
    expect(noteText(box)).not.toContain("aren’t indexed yet");
    expect(noteText(box)).not.toContain("still building");
    box.unmount();
  });

  test("the button asks for a whole-index scan, not a folder one", async () => {
    // POST /api/index/scan (every configured root, no debounce) — NOT
    // /api/index/scan-folder, whose 15-minute floor would refuse exactly the
    // case this button exists for.
    const box = mount(scanStatus({ scanning: false }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer(uncovered)));
    expect(findByClass(box, "fh-index-cta")).toHaveLength(1);
    const button = findByClass(box, "fh-index-cta-btn") as { props: { onClick: () => void } }[];
    expect(button).toHaveLength(1);
    await flush(() => button[0].props.onClick());
    expect(scanCalls).toEqual(["/api/index/scan"]);
    // And the parent is told to look at the status again NOW: its poll is on a
    // ten-second idle beat, so without this the run the user just started
    // would not exist as far as this note is concerned.
    expect(scanRequested).toBe(1);
    box.unmount();
  });

  test("does not re-offer the button while the poll has yet to see the scan", async () => {
    // The POST returns in milliseconds; the poll answers when it answers. In
    // between, the CTA used to go straight back to "Index my files" — a
    // click that reads as a no-op on the one screen whose whole point is that
    // waiting is futile, and whose obvious response is to click again.
    const box = mount(scanStatus({ scanning: false }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer(uncovered)));
    type Button = { props: { onClick: () => void; disabled?: boolean } };
    const button = findByClass(box, "fh-index-cta-btn") as Button[];
    await flush(() => button[0].props.onClick());
    expect((findByClass(box, "fh-index-cta-btn") as Button[])[0].props.disabled).toBe(true);
    // Poll catches up: now "building" is the true claim, and it comes with a
    // count, back in the note (the CTA disappears once `gap` is no longer
    // `buildable`).
    box.poll(scanStatus({ scanning: true, files: 21 }));
    expect(noteText(box)).toContain("still building");
    expect(findByClass(box, "fh-index-cta")).toHaveLength(0);
    box.unmount();
  });

  test("a stale `scanning` gives way to the poll saying nothing runs", async () => {
    // The other route into the twenty-minute wedge: this answer was ranked
    // while the startup scan was alive, then that worker died. Status reports
    // idle (after ABANDONED_RUN_S), `last_completed_at` never moves so no
    // lifecycle event re-ranks anything, and trusting `reason` would leave
    // "still building" — with a frozen file count — on screen forever.
    const box = mount(scanStatus({ scanning: false }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer({ ...uncovered, reason: "scanning" })));
    const note = noteText(box);
    expect(note).not.toContain("still building");
    expect(findByClass(box, "fh-index-cta-btn")).toHaveLength(1);
    box.unmount();
  });

  test("a live scan still says building, with its progress", async () => {
    // The other half of the same distinction: when a scan really is running,
    // waiting IS the advice — and the count is what tells the user that
    // "building" is a live claim rather than the wedged one above.
    const box = mount(scanStatus({ scanning: true, files: 12345 }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer(uncovered)));
    const note = noteText(box);
    expect(note).toContain("still building");
    expect(note).toContain("12,345 files so far");
    box.unmount();
  });

  test("a scan started since the answer was ranked flips the note off the poll", async () => {
    // `reason` was fixed when the answer was ranked, so the status poll is
    // the only thing that can report the scan the button just started. Same
    // uncovered answer, `scanning: true` from the poll.
    const box = mount(scanStatus({ scanning: true }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer(uncovered)));
    expect(noteText(box)).toContain("still building");
    box.unmount();
  });

  test("indexing turned off keeps its own message and offers no scan", async () => {
    const box = mount(scanStatus({ scanning: false }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer({ ...uncovered, reason: "disabled" })));
    const note = noteText(box);
    expect(note).toContain("File indexing is off");
    expect(note).not.toContain("Index them now");
    box.unmount();
  });

  test("no Full Disk Access offers the grant, not a scan", async () => {
    // The packaged mac app without FDA: no scan may start (shell/index_gate.py),
    // so "Index my files" would be a button that cannot work. The callout asks
    // for the grant instead, and the note says nothing on top of it.
    const box = mount(scanStatus({ scanning: true }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer({ ...uncovered, reason: "fda" })));
    const cta = findByClass(box, "fh-index-cta-text") as { props: { children: unknown } }[];
    expect(cta.length).toBe(1);
    expect(String(cta[0].props.children)).toContain("Full Disk Access");
    expect(findByClass(box, "fh-index-cta-btn").length).toBe(1);
    expect(scanCalls).toEqual([]);
    expect(noteText(box)).not.toContain("still building");
    box.unmount();
  });

  test("a permanently uncoverable root offers no scan either", async () => {
    // A button that cannot work is worse than none: no scan will ever cover a
    // mount-backed root.
    const box = mount(scanStatus({ scanning: false }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer({ ...uncovered, reason: "mount" })));
    const note = noteText(box);
    expect(note).toContain("can’t be indexed");
    expect(note).not.toContain("Index them now");
    box.unmount();
  });
});

describe("the scan CTA follows the note's own precedence guards", () => {
  const uncovered = { covered: false, reason: "uncovered" as const, hits: [], total: 0 };

  // Regression for `gap` reading `displayAnswer` alone: a held uncovered
  // answer kept the CTA on screen after the note itself had moved on to
  // "Keep typing…", offering "Index my files" next to a note that no longer
  // has an uncovered answer to report on at all.
  test("dropping below MIN_QUERY_CHARS removes the CTA along with the note's claim", async () => {
    const box = mount(scanStatus({ scanning: false }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer(uncovered)));
    expect(findByClass(box, "fh-index-cta")).toHaveLength(1);

    await flush(() => box.input().props.onChange({ target: { value: "r" } }));
    expect(noteText(box)).toContain("Keep typing");
    expect(findByClass(box, "fh-index-cta")).toHaveLength(0);
    box.unmount();
  });

  // Same bug, the other guard: once an address resolves the Open row is the
  // whole story, and the CTA has nothing left to add to it.
  test("a resolved address removes the CTA even with a held uncovered answer", async () => {
    const box = mount(scanStatus({ scanning: false }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer(uncovered)));
    expect(findByClass(box, "fh-index-cta")).toHaveLength(1);

    await flush(() => box.input().props.onChange({ target: { value: "/tmp/report.csv" } }));
    // Past the address stat's own trailing debounce.
    await flush(() => clock.advance(INSTANT_DEBOUNCE_MS));
    await flush(() => statCalls[statCalls.length - 1].resolve({
      path: "/tmp/report.csv", name: "report.csv", is_dir: false, size: 1, mtime: 1, templates: [],
    }));
    expect(box.renderer.root.findAllByProps({ id: "fh-row-0" }).length).toBeGreaterThan(0);
    expect(findByClass(box, "fh-index-cta")).toHaveLength(0);
    box.unmount();
  });
});

describe("the scan latch is one-shot: the poll owns the state once it sees the run", () => {
  const uncovered = { covered: false, reason: "uncovered" as const, hits: [], total: 0 };

  // Regression for `pendingBuild` never being cleared: a scan that dies
  // between two polls without moving `last_completed_at` left
  // `scanStarting`'s last clause (`completedAt === pending.completedAt`) true
  // again, re-arming "Starting the scan…" (disabled) for the rest of the
  // 20s grace window on the one screen whose whole point is that waiting is
  // futile — and blocking the retry the button exists to offer.
  test("a scan that dies after the poll saw it running re-offers an enabled button", async () => {
    const box = mount(scanStatus({ scanning: false, last_completed_at: 1000 }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer(uncovered)));
    type Button = { props: { onClick: () => void; disabled?: boolean } };
    const button = () => (findByClass(box, "fh-index-cta-btn") as Button[])[0];
    await flush(() => button().props.onClick());
    expect(button().props.disabled).toBe(true);

    // The poll sees the run: the latch's one job is done.
    await flush(() => box.poll(scanStatus({ scanning: true, last_completed_at: 1000 })));
    expect(findByClass(box, "fh-index-cta")).toHaveLength(0);

    // The worker dies without moving `last_completed_at`. If the latch were
    // still armed, `scanStarting` would read this as the SAME pending scan
    // and re-disable the button reading "Starting the scan…".
    await flush(() => box.poll(scanStatus({ scanning: false, last_completed_at: 1000 })));
    const retry = button() as Button & { props: { children: unknown } };
    expect(retry.props.disabled).toBe(false);
    // Enabled AND saying the true thing: no scan is starting, so the button
    // has to read as the offer again, not as a claim about a dead run.
    expect(retry.props.children).toBe("Index my files");
    box.unmount();
  });
});

describe("the empty (buildable) note paints no leading separator", () => {
  const uncovered = { covered: false, reason: "uncovered" as const, hits: [], total: 0 };

  // Regression for the slow-search suffix rendering unconditionally: the
  // `buildable` branch of the note cascade returns null (the `.fh-index-cta`
  // callout carries the message instead), so the suffix used to be the ONLY
  // content of the paragraph — a leading "· Searching…" separating nothing.
  test("the slow-search suffix drops its leading dot while the note is empty", async () => {
    const box = mount(scanStatus({ scanning: false }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer(uncovered)));
    expect(noteText(box)).toBe("");

    // Extend the query so a new request is pending (and left hanging). The
    // debounce timer and the `slow` timer are each scheduled by an effect
    // that only runs once React re-renders on the PREVIOUS timer firing, so
    // each has to fire in its own flush — advancing past both in one call
    // races ahead of the effect that schedules the second timer.
    await flush(() => box.input().props.onChange({ target: { value: "reports" } }));
    await flush(() => clock.advance(INSTANT_DEBOUNCE_MS)); // past the trailing debounce
    await flush(() => clock.advance(PENDING_INDICATOR_MS + 50)); // past the slow threshold
    expect(noteText(box)).toBe("Searching…");
    box.unmount();
  });
});

// The covered-but-empty scan trigger (SPEC-empty-search-scan.md): a settled
// answer that says the root IS covered (reason === "") but found no files is
// real evidence the index may be behind this exact query, so the box asks
// for a background scan of the answer's own root via `requestFolderScan`
// (POST /api/index/scan-folder) — silently, with no button and no error
// surface either way. Mirrors the sibling coverage in
// useListingSearch.render.test.ts for the in-folder box.
describe("a covered folder with a genuinely empty answer: fire a scan (SPEC-empty-search-scan.md)", () => {
  test("asks for a scan of the answer's own root", async () => {
    const box = mount();
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer()));
    expect(folderScanCalls).toEqual([HOME]);
    box.unmount();
  });

  test("does not fire when the answer has at least one file hit", async () => {
    const box = mount();
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer({ hits: [hit("report.csv")] })));
    expect(folderScanCalls).toEqual([]);
    box.unmount();
  });

  test("does not fire for mount / package / ignored / disabled / fda / uncovered — no scan will ever cover them, or one is already offered separately", async () => {
    for (const reason of [
      "mount",
      "package",
      "ignored",
      "disabled",
      "fda",
      "uncovered",
    ] as const) {
      const box = mount();
      await type(box, "report");
      await flush(() =>
        rankCalls[0].resolve(answer({ covered: false, reason, hits: [] })),
      );
      expect(folderScanCalls).toEqual([]);
      box.unmount();
    }
  });

  test("does not fire for a one-character query (never even asks the index)", async () => {
    const box = mount();
    await type(box, "a");
    expect(rankCalls).toHaveLength(0);
    expect(folderScanCalls).toEqual([]);
    box.unmount();
  });

  test("fires once for a given query, not once per re-render or a lifecycle bump re-asking it", async () => {
    const box = mount();
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer()));
    expect(folderScanCalls).toEqual([HOME]);

    // A lifecycle bump (the shared index-status poll noticing
    // `last_completed_at` moved) re-runs the SAME query — Part 2 of the
    // spec, no retyping needed. That must not fire a second scan for a
    // query that already asked.
    await flush(() => noteIndexLifecycle());
    await flush(() => clock.advance(INSTANT_DEBOUNCE_MS));
    expect(rankCalls.filter((c) => c.q === "report").length).toBeGreaterThan(1);
    await flush(() => rankCalls[rankCalls.length - 1].resolve(answer()));
    expect(folderScanCalls).toEqual([HOME]);
    box.unmount();
  });

  test("a DIFFERENT query fires its own scan", async () => {
    const box = mount();
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer()));
    expect(folderScanCalls).toEqual([HOME]);

    await type(box, "reportx");
    await flush(() => rankCalls[rankCalls.length - 1].resolve(answer()));
    expect(folderScanCalls).toEqual([HOME, HOME]);
    box.unmount();
  });

  test("a route refusal is silent — no error, no retry", async () => {
    folderScanReply = { started: false, why: "debounced" };
    const box = mount();
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer()));
    expect(folderScanCalls).toEqual([HOME]);
    expect(noteText(box)).not.toContain("could not");
    expect(noteText(box)).toContain("No file name matched");
    box.unmount();
  });

  test("a thrown fetch (the promise itself rejects) is silent too", async () => {
    folderScanThrows = true;
    const box = mount();
    await type(box, "report");
    // The rank resolve itself must not throw/reject the render even though
    // the scan POST it triggers does. `folderScanCalls` still gets the
    // attempted call (the fake `fetch` pushes to it BEFORE deciding whether
    // to reject — code review finding 8): a bare `toEqual([])` here would
    // pass just as well with the whole trigger deleted, which is exactly
    // the "worthless test" the finding called out. Proving the call
    // happened AND that the render stayed healthy is what actually verifies
    // the rejection was swallowed rather than never attempted.
    await flush(() => rankCalls[0].resolve(answer()));
    expect(folderScanCalls).toEqual([HOME]);
    expect(noteText(box)).toContain("No file name matched");
    box.unmount();
  });

  test("verified against a PRE-EXISTING answer object, not only a freshly created one", async () => {
    const box = mount();
    await type(box, "report");
    const reply = answer({ base: "/Users/me/sub" });
    await flush(() => rankCalls[0].resolve(reply));
    expect(folderScanCalls).toEqual(["/Users/me/sub"]);
    box.unmount();
  });

  test("bumps the caller's onScanRequested once the scan request resolves, restarting the poll's idle beat", async () => {
    const box = mount();
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer()));
    expect(scanRequested).toBe(1);
    box.unmount();
  });

  // Part 3 of the spec: the note's own copy while the triggered scan runs.
  // `displayAnswer.reason` is "" (covered) and was frozen at rank time; only
  // a CONFIRMED-started scan of THIS root can say a build is in progress
  // (code review findings 2 & 3 — gated on `emptyScanRunning`, set from
  // `requestFolderScan`'s own `started` reply, never the live status poll's
  // machine-wide `scanning`). With the default `folderScanReply = {started:
  // true}`, that confirmation lands in the SAME flush as the rank reply —
  // no separate `box.poll(...)` needed, unlike the old (wrong) design this
  // test used to verify.
  test("switches to the 'still building' copy the moment the scan request confirms started", async () => {
    const box = mount(scanStatus({ scanning: false }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer()));
    expect(folderScanCalls).toEqual([HOME]);
    expect(noteText(box)).toContain("still building");
    box.unmount();
  });

  test("code review finding 2 regression: an unrelated machine-wide scan must not claim OUR root is building", async () => {
    // The live poll (`scanning: true`) reports some scan running somewhere
    // on the machine, but OUR OWN `requestFolderScan` was refused
    // (`started: false`) — the note must stay plain, not read the unrelated
    // scan as evidence a build is in progress for THIS root.
    folderScanReply = { started: false, why: "debounced" };
    const box = mount(scanStatus({ scanning: true, files: 42 }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer()));
    expect(folderScanCalls).toEqual([HOME]);
    expect(noteText(box)).toContain("No file name matched");
    expect(noteText(box)).not.toContain("still building");
    box.unmount();
  });

  test("stays plain when the poll has not answered yet (null) and no scan of our own was confirmed", async () => {
    // No confirmed scan of our own (a refusal) means no "still building",
    // whatever the poll — here, absent (null) entirely — says.
    folderScanReply = { started: false, why: "debounced" };
    const box = mount(null);
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer()));
    expect(noteText(box)).toContain("No file name matched");
    expect(noteText(box)).not.toContain("still building");
    box.unmount();
  });

  test("a covered answer WITH hits never loses them to an unrelated scan running at the same time", async () => {
    const box = mount(scanStatus({ scanning: true, files: 5 }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer({ hits: [hit("report.csv")] })));
    expect(noteText(box)).not.toContain("still building");
    box.unmount();
  });

  // Code review finding 6: the covered branch used to read `displayAnswer`
  // (which can hold a PREVIOUS query's answer across a failed request)
  // rather than testing the current request's own outcome. A held
  // covered-but-empty answer plus a now-failed request for a DIFFERENT
  // query must never read as "our new query's scan is still building".
  test("finding 6: a failed request does not read a held empty answer as evidence for the new query", async () => {
    const box = mount();
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer())); // covered, empty -> held
    expect(folderScanCalls).toEqual([HOME]);
    expect(noteText(box)).toContain("still building");

    await type(box, "reportx");
    await flush(() => rankCalls[rankCalls.length - 1].reject("network error"));
    // The held answer is still "" / empty, but THIS query's request failed —
    // `failure !== ""` must keep the note from claiming a build is running
    // for a query that never actually got a covered-but-empty verdict.
    expect(noteText(box)).not.toContain("still building");
    box.unmount();
  });
});

// AI search executes its spec against the same file index
// (routers/search._search_index), so offering it — or promising it "can
// answer in the meantime" — when there is no index built is a dead end: the
// click produces the exact "file index has not been built yet" error the
// note was standing next to. `aiSearchUsable`/`has_index` gate that offer.
describe("the AI offer is gated on has_index", () => {
  const uncovered = { covered: false, reason: "mount" as const, hits: [], total: 0 };

  test("has_index: false hides the Search with AI row entirely", async () => {
    const box = mount(scanStatus({ scanning: false, has_index: false }));
    await type(box, "zzzqqqnomatch");
    await flush(() => rankCalls[0].resolve(answer({ hits: [], total: 0 })));
    expect(findByClass(box, "fh-ai-row")).toHaveLength(0);
    expect(noteText(box)).not.toContain("AI search");
    box.unmount();
  });

  test("has_index: false drops the AI clause from an uncoverable-root note", async () => {
    const box = mount(scanStatus({ scanning: false, has_index: false }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer(uncovered)));
    const note = noteText(box);
    expect(note).toContain("can’t be indexed");
    expect(note).not.toContain("AI search");
    box.unmount();
  });

  test("has_index: true keeps the Search with AI row and the note's AI clause", async () => {
    const box = mount(scanStatus({ scanning: false, has_index: true }));
    await type(box, "report");
    await flush(() => rankCalls[0].resolve(answer(uncovered)));
    const note = noteText(box);
    expect(note).toContain("can’t be indexed");
    expect(note).toContain("AI search");
    expect(findByClass(box, "fh-ai-row")).toHaveLength(1);
    box.unmount();
  });
});

// The "All files" control in the search bar: a NAVIGATION shortcut to the
// home directory, not a search modifier — same handler as the recents
// screen's "Browse files" CTA (`navigate(home, { isDir: true })`). It must
// open the home dir without touching the query/search state at all.
describe("the All files control in the search bar", () => {
  test("navigates to the home directory as a folder", async () => {
    const box = mount();
    const btn = box.renderer.root.findByProps({ "aria-label": "All files" });
    await flush(() => (btn.props as { onClick: () => void }).onClick());
    expect(navPushes).toHaveLength(1);
    expect(navPushes[0]).toBe("/explorer/view" + HOME);
    box.unmount();
  });

  test("leaves the search query untouched", async () => {
    const box = mount();
    await type(box, "report");
    const btn = box.renderer.root.findByProps({ "aria-label": "All files" });
    await flush(() => (btn.props as { onClick: () => void }).onClick());
    expect(box.input().props.value).toBe("report");
    // No extra rank request went out as a side effect of the click.
    expect(rankCalls.filter((c) => c.q === "report")).toHaveLength(1);
    box.unmount();
  });
});

// A1 (code review): `q` used to be `query.trim()`, which silently dropped a
// leading/trailing whitespace run before it ever reached `indexRank` —
// defeating the whole search-trailing-space grammar (A3, DECISIONS.md) one
// layer below where `expand_whitespace_query` (fused_render/index/query.py)
// could ever see the space it exists to treat as meaningful.
describe("A1: the query reaches indexRank verbatim, whitespace and all", () => {
  test("a trailing space is sent to the server exactly as typed, not trimmed away", async () => {
    const box = mount();
    await type(box, "src ");
    expect(rankCalls.filter((c) => c.q === "src ")).toHaveLength(1);
    box.unmount();
  });

  test("'src' and 'src ' are genuinely different queries: no memo hit across the trim boundary", async () => {
    // Before the fix, `query.trim()` folded "src" and "src " into the
    // identical memo key — a real bug independent of the server, since
    // `expand_whitespace_query` resolves them to different patterns ("src"
    // substring-mode vs "**src**" glob-mode).
    const box = mount();
    await type(box, "src");
    await flush(() => rankCalls[0].resolve(answer({ hits: [hit("src.txt")], total: 1 })));
    await type(box, "src ");
    expect(rankCalls.filter((c) => c.q === "src ")).toHaveLength(1);
    box.unmount();
  });

  test("a single real character padded with spaces still fails the MIN_QUERY_CHARS gate", async () => {
    // "a " is two raw characters but only one of real content — the same
    // thin, near-noise query MIN_QUERY_CHARS exists to refuse, so the gate
    // is measured on trimmed length, not raw length.
    const box = mount();
    await type(box, "a ");
    expect(rankCalls.filter((c) => c.q === "a ")).toHaveLength(0);
    box.unmount();
  });

  test("a whitespace-only query never fires a request — nothing to search for (A2)", async () => {
    const box = mount();
    await type(box, "   ");
    expect(rankCalls.filter((c) => c.q === "   ")).toHaveLength(0);
    box.unmount();
  });

  test("a whitespace-only query does not switch the page into search mode", async () => {
    // `active` (and the panel it hands the page body to) reads a TRIMMED
    // check, matching `expand_whitespace_query`'s own "nothing to search
    // for" collapse (A2) — an all-space box is not meaningfully "active"
    // search, however many spaces it holds.
    let active = true;
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        createElement(FilesSearch, {
          home: HOME,
          initialQuery: "",
          indexScan: null,
          onActiveChange: (a: boolean) => {
            active = a;
          },
          onScanRequested: () => {},
        }),
      );
    });
    mounted.push(renderer);
    const input = () => renderer.root.findByProps({ className: "files-search-input" });
    await flush(() => input().props.onChange({ target: { value: "   " } }));
    expect(active).toBe(false);
    renderer.unmount();
  });
});

describe("reload with a ?q= that carries a committed AI search (code review finding)", () => {
  test("a trailing space in the restored query does not blank the re-run AI result", async () => {
    // `?q=report+` round-trips to `initialQuery === "report "` (a real,
    // meaningful trailing space — see A1/D-new). Before the fix, the reload
    // effect ran `runAi(initialQuery.trim())`, so `ai.query` ended up
    // "report" while `q` (this box's live query state, seeded from the same
    // untrimmed `initialQuery`) stayed "report ". `showingAi` requires
    // `ai.query === q`, so it was permanently false: the model call still
    // fired and got billed, but its result never rendered. `runAi` must get
    // the SAME untrimmed string as `q` for the two to ever agree again.
    const box = mount(null, "report ");
    // The reload effect's AI call, then its two-step pipeline
    // (/api/ai -> /api/search/files), all resolve on this file's fake fetch
    // without needing to be driven by hand — see `fakeFetch` above.
    await flush();
    await flush();
    await flush();
    expect(aiCalls).toHaveLength(1);
    expect(searchFilesCalls).toHaveLength(1);
    // showingAi === true renders AiResults (fh-ai-badge), not the ordinary
    // fh-panel note — this is the one observable proof the result actually
    // reached the screen instead of being silently discarded.
    expect(findByClass(box, "fh-ai-badge")).toHaveLength(1);
    expect(
      box.renderer.root.findAllByProps({ id: "fh-ai-hit-" + HOME + "/report.csv" }).length,
    ).toBeGreaterThan(0);
    box.unmount();
  });
});

describe("an S3 address typed into the home box (S3 index on)", () => {
  // The S3 index is Fused Workbench (platform/lib/canvases-flag) AND its
  // flag (platform/lib/s3-flag): module state that outlives a test, published
  // ON per test and back OFF after, whatever the outcome.
  const s3On = () => {
    publishCanvasesFlag(true);
    publishS3IndexFlag(true);
  };
  afterEach(() => {
    publishCanvasesFlag(false);
    publishS3IndexFlag(false);
  });

  const BUCKET_ROW = {
    url: "s3://fused-asset/fused-js/",
    key: "fused-js/",
    is_dir: true,
    size: null,
    mtime: null,
  };

  async function settle(): Promise<void> {
    for (let i = 0; i < 6; i++) await flush();
  }

  test("runs the bucket search (not the local one) and lists its rows under the open hint", async () => {
    s3On();
    remoteRankReply = { ready: true, hits: [BUCKET_ROW], total: 1, truncated: false };
    const box = mount();
    await type(box, "s3://fused");
    await settle();
    expect(remoteRankCalls).toEqual(["s3://fused"]);
    expect(rankCalls).toHaveLength(0);
    expect(noteText(box)).toContain("to open s3://fused/");
    expect(box.renderer.root.findAllByProps({ role: "listbox" })).toHaveLength(1);
    expect(findByClass(box, "fh-remote-row")).toHaveLength(1);
    expect(findByClass(box, "fh-ai-row")).toHaveLength(0);
    box.unmount();
  });

  test("a bare Enter opens the typed address; an arrowed-to bucket row opens that row", async () => {
    s3On();
    remoteRankReply = { ready: true, hits: [BUCKET_ROW], total: 1, truncated: false };
    const box = mount();
    await type(box, "s3://fused");
    await settle();
    await pressEnter(box);
    expect(navPushes).toHaveLength(1);
    expect(navPushes[0]).toContain("fused");
    expect(navPushes[0]).not.toContain("fused-js");
    await flush(() =>
      box.input().props.onKeyDown({ key: "ArrowDown", preventDefault: () => {} }),
    );
    await pressEnter(box);
    expect(navPushes).toHaveLength(2);
    expect(navPushes[1]).toContain("fused-js");
    box.unmount();
  });

  test("flag off: the same text is an ordinary local query and the bucket is never asked", async () => {
    const box = mount();
    await type(box, "s3://fused");
    await settle();
    expect(remoteRankCalls).toHaveLength(0);
    expect(rankCalls.map((c) => c.q)).toEqual(["s3://fused"]);
    box.unmount();
  });

  test("Workbench on but the S3 index flag off: still an ordinary query, no bucket asked, no All S3", async () => {
    publishCanvasesFlag(true);
    const box = mount();
    await type(box, "s3://fused");
    await settle();
    expect(remoteRankCalls).toHaveLength(0);
    expect(rankCalls.map((c) => c.q)).toEqual(["s3://fused"]);
    expect(box.renderer.root.findAll((n) => n.props?.["aria-label"] === "All S3")).toHaveLength(0);
    box.unmount();
  });
});

describe("lead rows (the New tab page's Switch to tab): first in the one keyboard list", () => {
  function mountWithLead(keys: string[], picks: string[]) {
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        createElement(FilesSearch, {
          home: HOME,
          initialQuery: "",
          indexScan: null,
          onActiveChange: () => {},
          onScanRequested: () => {},
          lead: {
            keys,
            onPick: (key: string) => picks.push(key),
            render: ({ listId, activeKey, idOf }) =>
              createElement(
                "ul",
                { id: listId, role: "listbox" },
                keys.map((k) =>
                  createElement("li", { key: k, id: idOf(k), className: "lead-row" + (activeKey === k ? " is-active" : "") }, k),
                ),
              ),
          },
        }),
      );
    });
    mounted.push(renderer);
    return {
      renderer,
      input: () => renderer.root.findByProps({ className: "files-search-input" }),
    };
  }
  const activeLead = (box: { renderer: ReactTestRenderer }) =>
    box.renderer.root.findAll((n) => n.type === "li" && String(n.props.className).includes("lead-row is-active")).map((n) => n.props.id);

  test("drawn only while a query is typed, the first one pre-selected; Enter picks it", async () => {
    const picks: string[] = [];
    const box = mountWithLead(["t1", "t2"], picks);
    expect(activeLead(box)).toEqual([]);
    await type(box, "readme");
    await flush(() => rankCalls[0].resolve(answer({ hits: [hit("readme.md")], total: 1 })));
    expect(activeLead(box)).toEqual(["fh-lead-0"]);
    expect(box.input().props["aria-activedescendant"]).toBe("fh-lead-0");
    expect(box.input().props["aria-controls"]).toBe("fh-lead-list fh-result-list");
    // No file row is active while a lead row is.
    expect(findByClass(box, "fh-result").filter((n) => String((n as { props: { className: string } }).props.className).includes("is-active"))).toHaveLength(0);
    await pressEnter(box);
    expect(picks).toEqual(["t1"]);
    expect(navPushes).toHaveLength(0);
  });

  test("↓ walks the lead rows, then the results; Enter on a lead row picks it, on a file opens it", async () => {
    const picks: string[] = [];
    const box = mountWithLead(["t1", "t2"], picks);
    await type(box, "readme");
    await flush(() => rankCalls[0].resolve(answer({ hits: [hit("readme.md")], total: 1 })));
    await pressArrow(box, "down");
    expect(box.input().props["aria-activedescendant"]).toBe("fh-lead-1");
    await pressEnter(box);
    expect(picks).toEqual(["t2"]);
    await pressArrow(box, "down");
    expect(activeLead(box)).toEqual([]);
    expect(box.input().props["aria-activedescendant"]).toBe("fh-row-0");
    await pressEnter(box);
    expect(picks).toEqual(["t2"]);
    expect(navPushes).toHaveLength(1);
    await pressArrow(box, "up");
    expect(box.input().props["aria-activedescendant"]).toBe("fh-lead-1");
  });

  test("a one-character query (no result list yet) still walks the lead rows", async () => {
    const picks: string[] = [];
    const box = mountWithLead(["t1", "t2"], picks);
    await type(box, "r");
    expect(box.input().props["aria-activedescendant"]).toBe("fh-lead-0");
    // No result list under the threshold: the box controls the lead list alone.
    expect(box.input().props["aria-controls"]).toBe("fh-lead-list");
    await pressArrow(box, "down");
    expect(box.input().props["aria-activedescendant"]).toBe("fh-lead-1");
    await pressArrow(box, "down");
    expect(box.input().props["aria-activedescendant"]).toBe("fh-lead-0");
    await pressEnter(box);
    expect(picks).toEqual(["t1"]);
  });
});
