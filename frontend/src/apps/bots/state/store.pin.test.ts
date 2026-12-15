// PIN TO TOP ANSWERS AT ONCE (D1698): the row and the bar's rows move on the press, a poll that left before the
// server had the write keeps the pressed pin, and a refusal puts the row back and says so in the banner.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, expect, test } from "bun:test";

const { pollOnce, getState, setState, setBotPinned, resetPollForTests } = await import("./store");
const { setBotsRoot } = await import("../lib/root");
const { botsRowsNow, resetBotsPulseForTests } = await import("@platform/lib/botsPulse");

const realFetch = globalThis.fetch;
let serverPinned = false;
/** The flag POST's answer, settled by the test. */
let flag: { ok: () => void; fail: () => void } | null = null;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
(globalThis as { fetch: unknown }).fetch = (url: string | URL, init?: RequestInit) => {
  const u = String(url);
  if (u.startsWith("/api/bots?")) {
    return Promise.resolve(json({ bots: [{ id: "b1", name: "Scout", status: "idle", seq: 0, events: [], pinned: serverPinned }], ts: 0 }));
  }
  if (u === "/api/bots/b1/flag" && init?.method === "POST") {
    const want = (JSON.parse(String(init.body)) as { pinned: boolean }).pinned;
    return new Promise<Response>((resolve) => {
      flag = {
        ok: () => { serverPinned = want; resolve(json({ ok: true })); },
        fail: () => resolve(json({ detail: "disk full" }, 500)),
      };
    });
  }
  if (u.startsWith("/api/experts")) return Promise.resolve(json([]));
  return Promise.resolve(json({ ok: true }));
};
// The store is one module for every suite in the run: leave it as found.
afterAll(() => {
  setBotsRoot(null);
  setState({ bots: [], sel: null, events: {}, cursors: {}, seen: {}, banner: { show: false, text: "" } });
  resetBotsPulseForTests();
  (globalThis as { fetch: unknown }).fetch = realFetch;
});

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((ok) => setTimeout(ok, 0)); };
const pinned = () => getState().bots.find((b) => b.id === "b1")?.pinned;
const barPinned = () => botsRowsNow().find((b) => b.id === "b1")?.pinned;

test("a pin moves the row and the bar at once and survives a poll that left before the write", async () => {
  resetPollForTests();
  setBotsRoot(null); // off the page: the quiet merge only
  setState({ bots: [], sel: null, events: {}, cursors: {}, seen: {} });
  await pollOnce();
  expect(pinned()).toBe(false);

  setBotPinned(getState().bots[0], true);
  expect(pinned()).toBe(true);
  expect(barPinned()).toBe(true);

  await pollOnce(); // the server has not got the write yet
  expect(pinned()).toBe(true);

  flag!.ok();
  await settle();
  await pollOnce();
  expect(pinned()).toBe(true);
  expect(barPinned()).toBe(true);
});

test("a refused unpin puts the pin back and says why", async () => {
  setBotPinned(getState().bots[0], false);
  expect(pinned()).toBe(false);
  expect(barPinned()).toBe(false);

  flag!.fail();
  await settle();
  expect(pinned()).toBe(true);
  expect(barPinned()).toBe(true);
  expect(getState().banner.show).toBe(true);
  expect(getState().banner.text).toContain("Could not unpin Scout");

  await pollOnce();
  expect(pinned()).toBe(true);
});
