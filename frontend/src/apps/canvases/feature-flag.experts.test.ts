// Turning Canvases on seeds the shipped experts after the PUT has answered: the experts lists are told to read
// again a few times, so the new experts show up without a reload or the idle poll.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, expect, test } from "bun:test";

const w = window as unknown as Record<string, unknown>;
const real = { add: w.addEventListener, remove: w.removeEventListener, dispatch: w.dispatchEvent };
const bus = new EventTarget();
w.addEventListener = bus.addEventListener.bind(bus);
w.removeEventListener = bus.removeEventListener.bind(bus);
w.dispatchEvent = bus.dispatchEvent.bind(bus);
afterAll(() => {
  w.addEventListener = real.add;
  w.removeEventListener = real.remove;
  w.dispatchEvent = real.dispatch;
});

const { publishCanvasesEnabled, EXPERTS_SEEDED_AFTER_MS } = await import("./feature-flag");
const { BOTS_CHANGED_EVENT } = await import("@platform/lib/botsPulse");

test("turning Canvases on re-reads the experts after the seed's time; staying on or turning off does not", async () => {
  let heard = 0;
  bus.addEventListener(BOTS_CHANGED_EVENT, () => heard++);
  const realSet = globalThis.setTimeout;
  const delays: number[] = [];
  (globalThis as { setTimeout: unknown }).setTimeout = (fn: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    fn();
    return 0;
  };
  try {
    publishCanvasesEnabled(true);
    expect(delays).toEqual(EXPERTS_SEEDED_AFTER_MS);
    expect(heard).toBe(EXPERTS_SEEDED_AFTER_MS.length);
    publishCanvasesEnabled(true);
    publishCanvasesEnabled(false);
    expect(heard).toBe(EXPERTS_SEEDED_AFTER_MS.length);
  } finally {
    globalThis.setTimeout = realSet;
  }
});
