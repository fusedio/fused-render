// "Mark all as read" on the left bar's bots (rail-menu-lib `markBotsRead`,
// D1687): once the read marks are on the server, every other document hears
// it (botsPulse `announceBotsChanged`), so a second window's rings, count
// item and list drop the read bots now, not on its next 30 s poll.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, expect, test } from "bun:test";

// The shim's window hears nothing; this test needs real events on it.
const w = window as unknown as Record<string, unknown>;
const real = { add: w.addEventListener, remove: w.removeEventListener, dispatch: w.dispatchEvent };
const bus = new EventTarget();
w.addEventListener = bus.addEventListener.bind(bus);
w.removeEventListener = bus.removeEventListener.bind(bus);
w.dispatchEvent = bus.dispatchEvent.bind(bus);
// rail-menu-lib reaches the router, which reads `location` at module scope.
const realLocation = (globalThis as { location?: unknown }).location;
(globalThis as { location?: unknown }).location = new URL("http://x/");

// Each seen POST waits until the test lets it land; nothing else is answered.
const realFetch = globalThis.fetch;
const pending: { url: string; land: () => void }[] = [];
(globalThis as { fetch: unknown }).fetch = (url: string | URL, init?: RequestInit) => {
  const u = String(url);
  if (!/\/api\/bots\/[^/]+\/seen$/.test(u) || init?.method !== "POST") return Promise.reject(new Error(`unexpected ${u}`));
  return new Promise<Response>((ok) => {
    pending.push({ url: u, land: () => ok(new Response(JSON.stringify({ ok: true, seen_seq: 5 }), { status: 200, headers: { "Content-Type": "application/json" } })) });
  });
};

const { BOTS_CHANGED_EVENT, publishBots, resetBotsPulseForTests } = await import("@platform/lib/botsPulse");
const { markBotsRead } = await import("@shell/rail-menu-lib");

afterAll(() => {
  resetBotsPulseForTests();
  (globalThis as { fetch: unknown }).fetch = realFetch;
  (globalThis as { location?: unknown }).location = realLocation;
  w.addEventListener = real.add;
  w.removeEventListener = real.remove;
  w.dispatchEvent = real.dispatch;
});

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((ok) => setTimeout(ok, 0));
};

test("the other windows are told once every read mark has landed, not before", async () => {
  resetBotsPulseForTests();
  publishBots([
    { id: "a", status: "idle", seq: 5, news_seq: 5, seen_seq: 3 },
    { id: "b", status: "idle", seq: 5, news_seq: 5, seen_seq: 2 },
    { id: "read", status: "idle", seq: 5, news_seq: 5, seen_seq: 5 },
  ]);
  let told = 0;
  bus.addEventListener(BOTS_CHANGED_EVENT, () => told++);

  markBotsRead(["a", "b", "read"]);
  await settle();
  // One POST per unread bot; the read one needs none.
  expect(pending.map((p) => p.url.split("/").slice(-2, -1)[0])).toEqual(["a", "b"]);
  expect(told).toBe(0);

  pending[0]!.land();
  await settle();
  expect(told).toBe(0);

  pending[1]!.land();
  await settle();
  expect(told).toBe(1);
});
