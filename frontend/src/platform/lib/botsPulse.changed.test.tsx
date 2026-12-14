// "A bot just changed" (D1655): an Ignore in one document reaches every left-bar
// ring now — this document by a window event, every other one (a second tab, the
// shell around an embedded page) by the localStorage stamp's `storage` event —
// instead of waiting out the pulse's idle tick (30 s).
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, expect, test } from "bun:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";

// The shim's window hears nothing; this test needs real events on it.
const w = window as unknown as Record<string, unknown>;
const real = { add: w.addEventListener, remove: w.removeEventListener, dispatch: w.dispatchEvent };
const bus = new EventTarget();
w.addEventListener = bus.addEventListener.bind(bus);
w.removeEventListener = bus.removeEventListener.bind(bus);
w.dispatchEvent = bus.dispatchEvent.bind(bus);

const realFetch = globalThis.fetch;
let status = "error";
let asked = 0;
(globalThis as { fetch: unknown }).fetch = (url: string | URL) => {
  const u = String(url);
  if (u.startsWith("/api/bots/pulse")) asked++;
  const body = u.startsWith("/api/bots/pulse")
    ? { bots: [{ id: "b1", status, seq: 2, pinned: true, name: "B" }] }
    : u.startsWith("/api/experts") ? { experts: [] } : {};
  return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }));
};

const { useBotsPulse, announceBotsChanged, BOTS_ACTIVITY_KEY, resetBotsPulseForTests } = await import("./botsPulse");
type Pulse = ReturnType<typeof useBotsPulse>;

afterAll(() => {
  resetBotsPulseForTests();
  (globalThis as { fetch: unknown }).fetch = realFetch;
  w.addEventListener = real.add;
  w.removeEventListener = real.remove;
  w.dispatchEvent = real.dispatch;
});

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((ok) => setTimeout(ok, 0)); });

test("an Ignore here or in another document clears the ring's red without waiting for the idle tick", async () => {
  let seen: Pulse | null = null;
  function Ring() { seen = useBotsPulse(); return null; }
  const r = create(createElement(Ring));
  await settle();
  expect(seen!.error).toBe(1);

  // This document: the press announces, the pulse asks the server now.
  status = "idle";
  const before = asked;
  act(() => announceBotsChanged());
  await settle();
  expect(asked).toBe(before + 1);
  expect(seen!.error).toBe(0);

  // Another document (a second tab): only the storage stamp arrives here.
  status = "error";
  const ev = Object.assign(new Event("storage"), { key: BOTS_ACTIVITY_KEY });
  act(() => { window.dispatchEvent(ev); });
  await settle();
  expect(seen!.error).toBe(1);

  // Some other key is not a bot change.
  const n = asked;
  act(() => { window.dispatchEvent(Object.assign(new Event("storage"), { key: "fused-render:something-else" })); });
  await settle();
  expect(asked).toBe(n);
  act(() => r.unmount());
});
