// The flag's contract (tasks-left-flag.ts): the memo is the first answer and
// puts the class on <html> at init, the one prefs read overrides it (unless a
// publish happened meanwhile), a failed read keeps the memo, a `storage` event
// from another document is adopted, and subscribers hear only a real change.
// Each test loads a FRESH module instance (bun keys modules by specifier, query
// included) because the module reads its memo and wires its listener at import.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, beforeEach, expect, test } from "bun:test";
import { dropSharedPrefsRead, resetPrefsChannelForTests } from "@platform/lib/api";
import { rereadPrefsNow } from "@platform/lib/prefs-reread";
import { setRailOnLeft } from "@platform/lib/rail-side";

type Mod = typeof import("@platform/lib/tasks-left-flag");
type Deferred = { resolve: (v: unknown) => void; reject: (e: Error) => void };

const KEY = "fused-render:tasks-left";
const g = globalThis as Record<string, unknown>;
const saved = { window: g.window, document: g.document, localStorage: g.localStorage, fetch: g.fetch };

let store: Map<string, string>;
let classes: Set<string>;
let storageListeners: ((e: { key: string | null; newValue: string | null }) => void)[];
let pending: Deferred[];
let n = 0;

beforeEach(() => {
  store = new Map();
  classes = new Set();
  storageListeners = [];
  pending = [];
  g.localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
  g.window = {
    addEventListener: (t: string, fn: never) => {
      if (t === "storage") storageListeners.push(fn);
    },
    removeEventListener() {},
  };
  g.document = {
    visibilityState: "visible",
    addEventListener() {}, // prefs-reread listens for the window coming back
    documentElement: {
      classList: {
        toggle: (c: string, on: boolean) => void (on ? classes.add(c) : classes.delete(c)),
        contains: (c: string) => classes.has(c),
      },
    },
  };
  dropSharedPrefsRead();
  g.fetch = (() =>
    new Promise((resolve, reject) => {
      pending.push({
        resolve: (body) => resolve({ ok: true, status: 200, json: async () => body }),
        reject,
      });
    })) as unknown as typeof fetch;
});

afterEach(() => {
  resetPrefsChannelForTests(); // each case's module subscribed at import
  setRailOnLeft(false); // every module copy adopts into the one shared rail-side
  g.window = saved.window;
  g.document = saved.document;
  g.localStorage = saved.localStorage;
  g.fetch = saved.fetch;
});

async function load(): Promise<Mod> {
  const specifier = `./tasks-left-flag.ts?case${n++}`; // a variable: tsc must not resolve the query path
  return (await import(specifier)) as Mod;
}
const settle = () => new Promise<void>((r) => setTimeout(r, 0));
async function answer(i: number, body: unknown) {
  pending[i].resolve(body);
  await settle();
}
function count(m: Mod): { calls: number; off: () => void } {
  const box = { calls: 0, off: () => {} };
  box.off = m.subscribeTasksLeft(() => void box.calls++);
  return box;
}
const fireStorage = (key: string | null, newValue: string | null) =>
  storageListeners.forEach((fn) => fn({ key, newValue }));

test("with no memo the flag is off, there is no class, and one prefs read is made", async () => {
  const m = await load();
  expect(m.tasksLeftNow()).toBe(false);
  expect(classes.has(m.TASKS_LEFT_CLASS)).toBe(false);
  expect(pending).toHaveLength(1);
});

test("a memo of 1 is the value and the class at init, before the read answers", async () => {
  store.set(KEY, "1");
  const m = await load();
  expect(m.tasksLeftNow()).toBe(true);
  expect(classes.has(m.TASKS_LEFT_CLASS)).toBe(true);
});

test("the prefs read overrides the memo, rewrites it, fixes the class, and tells subscribers once", async () => {
  store.set(KEY, "1");
  const m = await load();
  const sub = count(m);
  await answer(0, { tasks_left_enabled: false });
  expect(m.tasksLeftNow()).toBe(false);
  expect(store.get(KEY)).toBe("0");
  expect(classes.has(m.TASKS_LEFT_CLASS)).toBe(false);
  expect(sub.calls).toBe(1);
});

test("a read that agrees with the memo changes nothing and tells nobody; absence reads as off", async () => {
  store.set(KEY, "1");
  const m = await load();
  const sub = count(m);
  await answer(0, { tasks_left_enabled: true });
  expect(m.tasksLeftNow()).toBe(true);
  expect(sub.calls).toBe(0);

  store.clear();
  const m2 = await load();
  await answer(1, {});
  expect(m2.tasksLeftNow()).toBe(false);
  expect(store.get(KEY)).toBe("0");
});

test("a failed read keeps the memo's value", async () => {
  store.set(KEY, "1");
  const m = await load();
  pending[0].reject(new Error("offline"));
  await settle();
  expect(m.tasksLeftNow()).toBe(true);
  expect(classes.has(m.TASKS_LEFT_CLASS)).toBe(true);
});

test("a publish sets the value, memo and class, and beats a read still in flight", async () => {
  const m = await load();
  const sub = count(m);
  m.publishTasksLeft(true);
  expect(m.tasksLeftNow()).toBe(true);
  expect(store.get(KEY)).toBe("1");
  expect(classes.has(m.TASKS_LEFT_CLASS)).toBe(true);
  expect(sub.calls).toBe(1);

  await answer(0, { tasks_left_enabled: false }); // departed before the publish
  expect(m.tasksLeftNow()).toBe(true);
  expect(store.get(KEY)).toBe("1");
  expect(sub.calls).toBe(1);

  m.publishTasksLeft(false);
  expect(classes.has(m.TASKS_LEFT_CLASS)).toBe(false);
  expect(sub.calls).toBe(2);
});

test("subscribers hear only a real change, and not after they unsubscribe", async () => {
  const m = await load();
  const sub = count(m);
  m.publishTasksLeft(false); // already off
  expect(sub.calls).toBe(0);
  m.publishTasksLeft(true);
  m.publishTasksLeft(true);
  expect(sub.calls).toBe(1);
  sub.off();
  m.publishTasksLeft(false);
  expect(sub.calls).toBe(1);
});

test("a storage event from another document updates value, class and subscribers without writing the memo", async () => {
  const m = await load();
  const sub = count(m);
  await answer(0, { tasks_left_enabled: false });
  const writes: string[] = [];
  const realSet = (g.localStorage as Storage).setItem;
  (g.localStorage as Storage).setItem = (k: string, v: string) => {
    writes.push(k);
    realSet.call(g.localStorage, k, v);
  };

  fireStorage("some-other-key", "1"); // not ours
  expect(m.tasksLeftNow()).toBe(false);

  fireStorage(KEY, "1");
  expect(m.tasksLeftNow()).toBe(true);
  expect(classes.has(m.TASKS_LEFT_CLASS)).toBe(true);
  expect(sub.calls).toBe(1);

  fireStorage(KEY, "1"); // same value: no notice
  expect(sub.calls).toBe(1);

  fireStorage(KEY, "0");
  expect(m.tasksLeftNow()).toBe(false);
  expect(classes.has(m.TASKS_LEFT_CLASS)).toBe(false);
  expect(sub.calls).toBe(2);
  expect(writes).toEqual([]);
});

test("a storage event beats a read still in flight", async () => {
  const m = await load();
  fireStorage(KEY, "1");
  await answer(0, { tasks_left_enabled: false });
  expect(m.tasksLeftNow()).toBe(true);
});

test("localStorage that throws is tolerated", async () => {
  g.localStorage = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("denied");
    },
  };
  const m = await load();
  expect(m.tasksLeftNow()).toBe(false);
  m.publishTasksLeft(true);
  expect(m.tasksLeftNow()).toBe(true);
  expect(classes.has(m.TASKS_LEFT_CLASS)).toBe(true);
});

test("a read does not land over a memo another document wrote while it was in flight", async () => {
  // The other document's write shows in storage at once; its event is still queued.
  const m = await load();
  store.set(KEY, "1");
  await answer(0, { tasks_left_enabled: false }); // departed before that write
  expect(store.get(KEY)).toBe("1");
  expect(m.tasksLeftNow()).toBe(false); // nothing adopted from the stale read…
  fireStorage(KEY, "1"); // …and the event, when it comes, is the answer
  expect(m.tasksLeftNow()).toBe(true);
  expect(classes.has(m.TASKS_LEFT_CLASS)).toBe(true);
});

test("a window coming back re-reads: a switch flipped where no memo reaches is adopted", async () => {
  const m = await load();
  await answer(0, { tasks_left_enabled: false });
  const sub = count(m);
  const before = pending.length;
  rereadPrefsNow();
  expect(pending.length).toBe(before + 1); // one fresh GET
  await answer(pending.length - 1, { tasks_left_enabled: true });
  expect(m.tasksLeftNow()).toBe(true);
  expect(store.get(KEY)).toBe("1");
  expect(classes.has(m.TASKS_LEFT_CLASS)).toBe(true);
  expect(sub.calls).toBe(1);
});

test("a failed re-read changes nothing, and a publish made meanwhile beats it", async () => {
  const m = await load();
  await answer(0, { tasks_left_enabled: true });
  rereadPrefsNow();
  pending[pending.length - 1].reject(new Error("asleep"));
  await settle();
  expect(m.tasksLeftNow()).toBe(true);

  rereadPrefsNow();
  m.publishTasksLeft(false); // the reader flipped the switch while the re-read was out
  await answer(pending.length - 1, { tasks_left_enabled: true });
  expect(m.tasksLeftNow()).toBe(false);
  expect(store.get(KEY)).toBe("0");
});

test("another document's PUT, told on the prefs channel, is adopted and beats a read in flight", async () => {
  if (typeof BroadcastChannel !== "function") return; // no channel here: the storage event and the re-read cover it
  const m = await load();
  const sub = count(m);
  const ch = new BroadcastChannel("fused-render:prefs");
  ch.postMessage({ prefs: { tasks_left_enabled: true } });
  ch.close();
  for (let i = 0; i < 20 && !m.tasksLeftNow(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(m.tasksLeftNow()).toBe(true);
  expect(store.get(KEY)).toBe("1");
  expect(classes.has(m.TASKS_LEFT_CLASS)).toBe(true);
  expect(sub.calls).toBe(1);

  await answer(0, { tasks_left_enabled: false }); // the first read, departed before the channel's word
  expect(m.tasksLeftNow()).toBe(true);
});

test("a window return that joins a re-read still out does not renew it: a publish made in between beats it", async () => {
  const m = await load();
  await answer(0, { tasks_left_enabled: false });
  rereadPrefsNow(); // the window comes back: one GET leaves
  const out = pending.length - 1;
  m.publishTasksLeft(true); // the switch is flipped here while it is out
  rereadPrefsNow(); // the window comes back again: the same GET is handed over again
  expect(pending.length - 1).toBe(out); // joined, not asked twice
  await answer(out, { tasks_left_enabled: false }); // the answer from before the flip
  expect(m.tasksLeftNow()).toBe(true);
  expect(store.get(KEY)).toBe("1");
  expect(classes.has(m.TASKS_LEFT_CLASS)).toBe(true);
});

test("a slow first read answered after a re-read's newer answer is dropped", async () => {
  store.set(KEY, "1");
  const m = await load(); // the first read leaves
  rereadPrefsNow(); // a second one leaves while it is out
  expect(pending.length).toBe(2);
  // The re-read saw a later write; it says what the memo says, so nothing changes on screen.
  await answer(1, { revision: 12, tasks_left_enabled: true });
  expect(m.tasksLeftNow()).toBe(true);
  await answer(0, { revision: 10, tasks_left_enabled: false }); // from before that write
  expect(m.tasksLeftNow()).toBe(true);
  expect(store.get(KEY)).toBe("1");
  expect(classes.has(m.TASKS_LEFT_CLASS)).toBe(true);
});

test("the later write wins whichever read arrives first, and an answer with no revision lands", async () => {
  const m = await load();
  rereadPrefsNow();
  await answer(0, { revision: 10, tasks_left_enabled: false }); // the older answer, first
  await answer(1, { revision: 12, tasks_left_enabled: true }); // the newer one, after it
  expect(m.tasksLeftNow()).toBe(true);
  rereadPrefsNow();
  await answer(2, { tasks_left_enabled: false }); // an old server: nothing to compare, so it lands
  expect(m.tasksLeftNow()).toBe(false);
  expect(store.get(KEY)).toBe("0");
});

test("the channel's word, when it is older than a read already taken, is dropped", async () => {
  if (typeof BroadcastChannel !== "function") return;
  const m = await load();
  await answer(0, { revision: 12, tasks_left_enabled: true }); // a read that saw the later write
  const sub = count(m);
  const ch = new BroadcastChannel("fused-render:prefs");
  ch.postMessage({ prefs: { revision: 11, tasks_left_enabled: false } }); // a slower PUT's answer, told late
  ch.postMessage({ prefs: { revision: 12, reader: { enabled: true }, tasks_left_enabled: true } }); // a marker: the first was heard
  ch.close();
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
  expect(m.tasksLeftNow()).toBe(true);
  expect(store.get(KEY)).toBe("1");
  expect(sub.calls).toBe(0);
});
