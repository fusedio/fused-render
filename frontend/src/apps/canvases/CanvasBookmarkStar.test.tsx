// The canvas sync strip's right end (Akshil, 2026-12-08): the canvas's
// bookmark star in place of the four leg dots, which moved beside the Sync
// log's title. The star bookmarks the bare canvas page, so a bookmark on that
// page with any query (the selected node's) still fills it, and pressing a
// filled star removes every one of them.
//
// A fetch stub, not a module mock (bookmarks-order.test.ts has the story):
// GET /api/bookmarks serves `server`; PUT replaces it.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

const { hydrateBookmarks, refreshBookmarks } = await import("@platform/lib/bookmarks");
const { CanvasBookmarkStar } = await import("./CanvasBookmarkStar");
const { SyncLegDots, SyncStrip } = await import("./SyncStrip");
const { emptySyncState } = await import("./sync-state");

let server: { id: string; name: string; url: string; created_at: number }[] = [];
const realFetch = globalThis.fetch;
function fakeFetch(url: string | URL, init?: RequestInit): Promise<Response> {
  if (String(url) !== "/api/bookmarks") return Promise.resolve(new Response("{}", { status: 200 }));
  if (init?.method === "PUT") {
    server = JSON.parse(String(init.body));
    return Promise.resolve(new Response("{}", { status: 200 }));
  }
  return Promise.resolve(new Response(JSON.stringify({ exists: true, bookmarks: server, missing: [] }), { status: 200 }));
}

beforeAll(async () => {
  globalThis.fetch = fakeFetch as typeof fetch;
  await hydrateBookmarks();
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const mounted: ReactTestRenderer[] = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
});

async function seed(items: typeof server): Promise<void> {
  server = JSON.parse(JSON.stringify(items));
  await refreshBookmarks();
}

function render(el: React.ReactElement): ReactTestRenderer {
  let r!: ReactTestRenderer;
  act(() => {
    r = create(el);
  });
  mounted.push(r);
  return r;
}

const starOf = (r: ReactTestRenderer): ReactTestInstance =>
  r.root.find((n) => n.type === "button" && String(n.props.className).includes("bookmark-star-btn"));

test("the strip ends in the canvas's star, not the leg dots", () => {
  const sync = emptySyncState("alpha");
  sync.watching = true;
  const r = render(
    <SyncStrip
      env="unstable"
      name="alpha"
      server={sync}
      queue={[]}
      failure={null}
      owned={null}
      live
      pull={{ busy: false, disabled: false, error: null, onPull: () => {} }}
      open={false}
      onToggle={() => {}}
      onBack={() => {}}
      workbenchUrl={null}
    />,
  );
  expect(starOf(r).props["aria-label"]).toBe("Bookmark this canvas");
  // The level dot stays; the four leg dots (each titled by its leg) are gone.
  expect(r.root.findAll((n) => typeof n.props.title === "string" && /^Disk/.test(n.props.title))).toHaveLength(0);
});

test("the leg dots draw one dot per leg, each named by its leg", () => {
  const sync = emptySyncState("alpha");
  const r = render(<SyncLegDots name="alpha" server={sync} queue={[]} failure={null} />);
  const titled = r.root.findAll((n) => n.type === "span" && typeof n.props.title === "string");
  expect(titled).toHaveLength(4);
});

test("a bookmark on the canvas page with a node in its query fills the star", async () => {
  await seed([{ id: "b1", name: "alpha", url: "/canvases/unstable/alpha?node=udf_1", created_at: 0 }]);
  const r = render(<CanvasBookmarkStar env="unstable" name="alpha" />);
  expect(starOf(r).props["aria-pressed"]).toBe(true);
  // Another canvas's bookmark does not.
  const other = render(<CanvasBookmarkStar env="unstable" name="beta" />);
  expect(starOf(other).props["aria-pressed"]).toBe(false);
});

test("a press adds the bare canvas page, and a press on a filled star removes every match", async () => {
  await seed([]);
  const r = render(<CanvasBookmarkStar env="unstable" name="alpha" />);
  await act(async () => {
    starOf(r).props.onClick({ stopPropagation() {} });
    await new Promise((done) => setTimeout(done, 20));
  });
  expect(server.map((b) => b.url)).toEqual(["/canvases/unstable/alpha"]);
  // The test DOM's window drops events, so the bookmarks signal never lands:
  // re-render by hand to read the store again.
  act(() => r.update(<CanvasBookmarkStar env="unstable" name="alpha" />));
  expect(starOf(r).props["aria-pressed"]).toBe(true);

  await seed([
    { id: "b1", name: "alpha", url: "/canvases/unstable/alpha", created_at: 0 },
    { id: "b2", name: "alpha node", url: "/canvases/unstable/alpha?node=udf_1", created_at: 0 },
    { id: "b3", name: "beta", url: "/canvases/unstable/beta", created_at: 0 },
  ]);
  const r2 = render(<CanvasBookmarkStar env="unstable" name="alpha" />);
  await act(async () => {
    starOf(r2).props.onClick({ stopPropagation() {} });
    await new Promise((done) => setTimeout(done, 20));
  });
  expect(server.map((b) => b.id)).toEqual(["b3"]);
});
