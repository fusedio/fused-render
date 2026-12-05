// The shared pins' store (SPEC §56 WS-58): read once, followed across
// windows on the prefs channel, changed by atomic ops (never a whole list),
// and not undone by another window's word while its own op is out.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { dropSharedPrefsRead, resetPrefsChannelForTests } from "@platform/lib/api";
import { applyPinOp, type SharedPinOp } from "./workspace-lib";
import { changeSharedPins, hydrateSharedPins, onSharedPins, resetSharedPinsForTests, sharedPins, type PinsHow } from "./shared-pins";

const realFetch = globalThis.fetch;
let server: { pinned_tabs: string[]; revision: number };
let ops: SharedPinOp[];
let holdOp: Promise<void> | null;
let refuse = false;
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
  const told: [string[], PinsHow][] = [];
  onSharedPins((p, how) => told.push([p, how]));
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
  expect(told).toEqual([[["/a"], "reverted"]]);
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
