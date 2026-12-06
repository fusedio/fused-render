// The shared pins' store (SPEC §56 WS-58): read once, followed across
// windows on the prefs channel, changed by atomic ops (never a whole list),
// and not undone by another window's word while its own op is out.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { dropSharedPrefsRead, resetPrefsChannelForTests } from "@platform/lib/api";
import { applyPinOp, type SharedPinOp } from "./workspace-lib";
import { changeSharedPins, hydrateSharedPins, onSharedPins, pinSpellingsOf, resetSharedPinsForTests, sharedPins, type PinsHow } from "./shared-pins";

const realFetch = globalThis.fetch;
let server: { pinned_tabs: string[]; revision: number };
let ops: SharedPinOp[];
let holdOp: Promise<void> | null;
let refuse = false;
let failReads = 0;
// Another window's op, landing on the server while ours is out.
let meanwhile: SharedPinOp | null;

beforeEach(() => {
  resetPrefsChannelForTests();
  resetSharedPinsForTests();
  dropSharedPrefsRead();
  server = { pinned_tabs: [], revision: 1_000 };
  ops = [];
  holdOp = null;
  refuse = false;
  failReads = 0;
  meanwhile = null;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      const op = JSON.parse(String(init.body)) as SharedPinOp;
      ops.push(op);
      if (holdOp) await holdOp;
      if (refuse) return new Response(JSON.stringify({ error: "no" }), { status: 500 });
      if (meanwhile) {
        server = { pinned_tabs: applyPinOp(server.pinned_tabs, meanwhile), revision: server.revision + 1 };
        meanwhile = null;
      }
      server = { pinned_tabs: applyPinOp(server.pinned_tabs, op), revision: server.revision + 1 };
    } else if (failReads > 0) {
      failReads -= 1;
      return new Response(JSON.stringify({ error: "down" }), { status: 500 });
    }
    return new Response(JSON.stringify(server), { status: 200 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  resetPrefsChannelForTests();
  resetSharedPinsForTests();
});

const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

function postElsewhere(p: unknown) {
  const ch = new BroadcastChannel("fused-render:prefs");
  ch.postMessage({ prefs: p });
  ch.close();
}

function listen() {
  // [list, how], and the kept pins when there are any.
  const told: (string[] | PinsHow)[][] = [];
  onSharedPins((p, how, kept) => told.push(kept.length ? [p, how, [...kept]] : [p, how]));
  return told;
}

test("read at boot, unknown until then", async () => {
  expect(sharedPins()).toBeNull();
  server.pinned_tabs = ["/tasks", "/apps/x"];
  await hydrateSharedPins();
  expect(sharedPins()).toEqual(["/tasks", "/apps/x"]);
});

test("a change is applied at once and sent as an op, never as the list", async () => {
  await hydrateSharedPins();
  const told = listen();
  void changeSharedPins({ op: "add", url: "/a", index: 0 });
  void changeSharedPins({ op: "add", url: "/b", index: 1 });
  expect(sharedPins()).toEqual(["/a", "/b"]);
  await tick();
  expect(ops).toEqual([
    { op: "add", url: "/a", index: 0 },
    { op: "add", url: "/b", index: 1 },
  ]);
  // The answer says what this window shows already: nothing told.
  expect(told).toEqual([]);
});

test("another window's change is followed", async () => {
  await hydrateSharedPins();
  const told = listen();
  postElsewhere({ revision: 5_000, pinned_tabs: ["/z"] });
  await tick();
  expect(told).toEqual([[["/z"], "remote"]]);
  postElsewhere({ revision: 5_001, pinned_tabs: ["/z"], reader: { enabled: true } });
  await tick();
  expect(told.length).toBe(1);
});

test("a concurrent write in another window wins nothing away: both changes stand", async () => {
  server.pinned_tabs = ["/a"];
  server.revision = 6_000;
  await hydrateSharedPins();
  const told = listen();
  let release!: () => void;
  holdOp = new Promise((r) => (release = r));
  meanwhile = { op: "add", url: "/theirs", index: 0 };
  void changeSharedPins({ op: "add", url: "/mine", index: 1 });
  await tick();
  // Their word arrives while ours is out (a list without ours): not
  // adopted, it would undo ours for a beat.
  postElsewhere({ revision: 6_001, pinned_tabs: ["/theirs", "/a"] });
  await tick();
  expect(sharedPins()).toEqual(["/a", "/mine"]);
  release();
  await tick();
  // Ours went in at its index of the list the server had then.
  expect(sharedPins()).toEqual(["/theirs", "/mine", "/a"]);
  expect(told).toEqual([[["/theirs", "/mine", "/a"], "remote"]]);
});

test("a refused op is read back and told as reverted (the strip keeps the tab)", async () => {
  server.pinned_tabs = ["/a"];
  server.revision = 7_000;
  await hydrateSharedPins();
  const told = listen();
  refuse = true;
  const ok = await changeSharedPins({ op: "add", url: "/mine", index: 1 });
  expect(ok).toBe(false);
  await tick();
  expect(sharedPins()).toEqual(["/a"]);
  expect(told).toEqual([[["/a"], "reverted", ["/mine"]]]);
});

test("a refused op keeps only ITS pins: a pin another window removed meanwhile is not kept", async () => {
  server.pinned_tabs = ["/a", "/gone"];
  server.revision = 7_100;
  await hydrateSharedPins();
  const told = listen();
  refuse = true;
  // Another window unpins /gone while ours is refused.
  server = { pinned_tabs: ["/a"], revision: 7_101 };
  await changeSharedPins({ op: "add", url: "/mine", index: 2 });
  await tick();
  expect(told).toEqual([[["/a"], "reverted", ["/mine"]]]);
});

test("a refused op's pins wait for a read that lands (a failed re-read keeps them)", async () => {
  server.pinned_tabs = ["/a"];
  server.revision = 7_200;
  await hydrateSharedPins();
  const told = listen();
  refuse = true;
  failReads = 1;
  await changeSharedPins({ op: "add", url: "/mine", index: 1 });
  await tick();
  expect(told).toEqual([]);
  postElsewhere({ revision: 7_300, pinned_tabs: ["/a"] });
  await tick();
  expect(told).toEqual([[["/a"], "reverted", ["/mine"]]]);
  // Spent once told: the next word is an ordinary one.
  postElsewhere({ revision: 7_301, pinned_tabs: ["/a", "/z"] });
  await tick();
  expect(told[1]).toEqual([["/a", "/z"], "remote"]);
});

test("ops leave one at a time, in order: a pin and its unpin never reach the server swapped", async () => {
  await hydrateSharedPins();
  let release!: () => void;
  holdOp = new Promise((r) => (release = r));
  void changeSharedPins({ op: "add", url: "/a", index: 0 });
  void changeSharedPins({ op: "remove", urls: ["/a"] });
  await tick();
  expect(ops).toEqual([{ op: "add", url: "/a", index: 0 }]);
  holdOp = null;
  release();
  await tick();
  expect(ops.map((o) => o.op)).toEqual(["add", "remove"]);
  expect(server.pinned_tabs).toEqual([]);
  expect(sharedPins()).toEqual([]);
});

test("a launch's windows each merge their own pins: add-only, none lost", async () => {
  // Two windows boot on old URLs; neither has read the list.
  server.revision = 8_000;
  await changeSharedPins({ op: "merge", urls: ["/w1a", "/w1b"] });
  resetSharedPinsForTests();
  await changeSharedPins({ op: "merge", urls: ["/w2"] });
  expect(server.pinned_tabs).toEqual(["/w1a", "/w1b", "/w2"]);
  expect(ops.every((o) => o.op === "merge")).toBe(true);
});

test("garbage on the wire is cleaned: no Home, no foreign origin, no duplicate", async () => {
  server.pinned_tabs = ["/a", "/home", "//evil.example/x", "/a", "https://evil.example/"];
  await hydrateSharedPins();
  expect(sharedPins()).toEqual(["/a"]);
});

test("one page stored in two spellings (two windows at once): shown once, the later spelling pruned so it holds no seat", async () => {
  const many = Array.from({ length: 48 }, (_, i) => `/p${i}`);
  server.pinned_tabs = ["/explorer/view/a.csv", "/explorer/view/a.csv?_mode=table", ...many];
  await hydrateSharedPins();
  expect(sharedPins()).toEqual(["/explorer/view/a.csv", ...many]);
  await tick();
  expect(ops).toEqual([{ op: "remove", urls: ["/explorer/view/a.csv?_mode=table"] }]);
  expect(server.pinned_tabs).toEqual(["/explorer/view/a.csv", ...many]);
  // 49 pages shown, 49 stored: the fiftieth page can still be pinned.
  expect(await changeSharedPins({ op: "add", url: "/fiftieth", index: 49 })).toBe(true);
  await tick();
  expect(server.pinned_tabs).toHaveLength(50);
  expect(sharedPins()?.[49]).toBe("/fiftieth");
});

test("a hidden spelling stored again after a prune is pruned again", async () => {
  server.pinned_tabs = ["/a", "/a?x=1"];
  await hydrateSharedPins();
  listen();
  await tick();
  expect(server.pinned_tabs).toEqual(["/a"]);
  // A late add in another window stores the same spelling again.
  server = { pinned_tabs: ["/a", "/a?x=1"], revision: server.revision + 1 };
  postElsewhere(server);
  await tick();
  expect(ops).toEqual([
    { op: "remove", urls: ["/a?x=1"] },
    { op: "remove", urls: ["/a?x=1"] },
  ]);
  expect(server.pinned_tabs).toEqual(["/a"]);
});

test("a prune that fails is not retried in a loop", async () => {
  server.pinned_tabs = ["/a", "/a?x=1"];
  refuse = true;
  await hydrateSharedPins();
  await tick(60);
  expect(ops).toEqual([{ op: "remove", urls: ["/a?x=1"] }]);
  // The unpin still knows every stored spelling.
  expect(pinSpellingsOf("/a")).toEqual(["/a", "/a?x=1"]);
});

test("an add the server took but could not seat (the list filled meanwhile) is refused: the strip keeps the tab", async () => {
  const full = Array.from({ length: 49 }, (_, i) => `/p${i}`);
  server.pinned_tabs = full;
  server.revision = 9_000;
  await hydrateSharedPins();
  const told = listen();
  // Another window takes the fiftieth seat while ours is on its way.
  meanwhile = { op: "add", url: "/theirs", index: 49 };
  expect(await changeSharedPins({ op: "add", url: "/mine", index: 49 })).toBe(true);
  await tick();
  expect(sharedPins()).toEqual([...full, "/theirs"]);
  expect(told).toEqual([[[...full, "/theirs"], "reverted", ["/mine"]]]);
});

test("an unpin also removes a spelling of its page another window stored unheard", async () => {
  server.pinned_tabs = ["/explorer/view/a.csv", "/b"];
  await hydrateSharedPins();
  // Another window pins the page in another mode; its word has not come.
  meanwhile = { op: "add", url: "/explorer/view/a.csv?_mode=table", index: 0 };
  await changeSharedPins({ op: "remove", urls: pinSpellingsOf("/explorer/view/a.csv") });
  await tick();
  expect(ops).toEqual([
    { op: "remove", urls: ["/explorer/view/a.csv"] },
    { op: "remove", urls: ["/explorer/view/a.csv?_mode=table"] },
  ]);
  expect(server.pinned_tabs).toEqual(["/b"]);
  expect(sharedPins()).toEqual(["/b"]);
});

test("a pin stored with a hash is known by that spelling (a reorder names the stored key)", async () => {
  server.pinned_tabs = ["/apps/a#section", "/b"];
  await hydrateSharedPins();
  expect(sharedPins()).toEqual(["/apps/a", "/b"]);
  expect(pinSpellingsOf("/apps/a")[0]).toBe("/apps/a#section");
});
