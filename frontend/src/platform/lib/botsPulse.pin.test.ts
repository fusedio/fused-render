// "Pin to top" answers at once, everywhere (D1698): this document's rows move on
// the press, an answer that lands while the write is out keeps the pressed pin,
// a refusal puts the row back, and every other window is told once the server
// has it.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, afterEach, expect, test } from "bun:test";

// The shim's window hears nothing; this test listens for the announce on it.
const w = window as unknown as Record<string, unknown>;
const real = { add: w.addEventListener, remove: w.removeEventListener, dispatch: w.dispatchEvent };
const bus = new EventTarget();
w.addEventListener = bus.addEventListener.bind(bus);
w.removeEventListener = bus.removeEventListener.bind(bus);
w.dispatchEvent = bus.dispatchEvent.bind(bus);

const { BOT_PIN_HELD_EVENT, BOT_PINS_CHANNEL, BOTS_CHANGED_EVENT, botsRowsNow, hearBotPins, heldPin, pinBotRow, publishBots, resetBotsPulseForTests } = await import("./botsPulse");

afterEach(() => resetBotsPulseForTests());
afterAll(() => {
  w.addEventListener = real.add;
  w.removeEventListener = real.remove;
  w.dispatchEvent = real.dispatch;
});

const row = (id: string, pinned: boolean) => ({ id, status: "idle", seq: 1, pinned, name: id });
const pinOf = (id: string) => botsRowsNow().find((b) => b.id === id)?.pinned;

/** A write the test settles by hand. */
function gate() {
  let ok!: () => void, fail!: (e: Error) => void;
  const p = new Promise<void>((res, rej) => { ok = res; fail = rej; });
  return { write: () => p, ok, fail };
}

test("the row moves on the press, stays through a stale answer, and the others are told once the server has it", async () => {
  publishBots([row("b1", false), row("b2", false)]);
  let told = 0;
  const hear = () => { told++; };
  window.addEventListener(BOTS_CHANGED_EVENT, hear);
  const g = gate();
  const done = pinBotRow("b1", true, g.write);

  expect(pinOf("b1")).toBe(true);
  expect(heldPin("b1")).toBe(true);
  // An answer from before the write (the page's poll, a self-poll) does not take the pin back.
  publishBots([row("b1", false), row("b2", false)]);
  expect(pinOf("b1")).toBe(true);
  expect(told).toBe(0);

  g.ok();
  await done;
  expect(pinOf("b1")).toBe(true);
  expect(heldPin("b1")).toBeUndefined();
  expect(told).toBe(1);
  window.removeEventListener(BOTS_CHANGED_EVENT, hear);
});

test("a refusal puts the row back and tells nobody", async () => {
  publishBots([row("b1", true)]);
  let told = 0;
  const hear = () => { told++; };
  window.addEventListener(BOTS_CHANGED_EVENT, hear);
  const g = gate();
  const done = pinBotRow("b1", false, g.write);
  expect(pinOf("b1")).toBe(false);

  g.fail(new Error("refused"));
  await expect(done).rejects.toThrow("refused");
  expect(pinOf("b1")).toBe(true);
  expect(heldPin("b1")).toBeUndefined();
  expect(told).toBe(0);
  window.removeEventListener(BOTS_CHANGED_EVENT, hear);
});

test("a second press while the first is out wins; the first one's refusal does not undo it", async () => {
  publishBots([row("b1", false)]);
  const first = gate(), second = gate();
  const a = pinBotRow("b1", true, first.write);
  const b = pinBotRow("b1", false, second.write);
  expect(pinOf("b1")).toBe(false);

  first.fail(new Error("refused"));
  await expect(a).rejects.toThrow("refused");
  expect(pinOf("b1")).toBe(false);
  expect(heldPin("b1")).toBe(false);

  second.ok();
  await b;
  expect(pinOf("b1")).toBe(false);
});

test("another document's press shows here as it is pressed, and its refusal puts the row back", async () => {
  publishBots([row("b1", false)]);
  hearBotPins();
  const other = new BroadcastChannel(BOT_PINS_CHANNEL); // the Bots page in a tab, say
  // This document says it heard a note (its Bots page re-reads then): wait for exactly that.
  const heard = () => new Promise<void>((ok) => window.addEventListener(BOT_PIN_HELD_EVENT, () => ok(), { once: true }));
  try {
    let next = heard();
    other.postMessage({ id: "b1", pinned: true, token: "t1", phase: "hold" });
    await next;
    expect(pinOf("b1")).toBe(true);
    // This document's own poll, before the write landed, does not take it back.
    publishBots([row("b1", false)]);
    expect(pinOf("b1")).toBe(true);
    next = heard();
    other.postMessage({ id: "b1", pinned: true, token: "t1", phase: "undo" });
    await next;
    expect(pinOf("b1")).toBe(false);
    expect(heldPin("b1")).toBeUndefined();
  } finally {
    other.close();
  }
});

test("a press here is told to every other document: held, then done", async () => {
  publishBots([row("b1", false)]);
  const other = new BroadcastChannel(BOT_PINS_CHANNEL);
  const heard: string[] = [];
  const both = new Promise<void>((ok) => {
    other.onmessage = (e: MessageEvent) => { heard.push(`${e.data.phase}:${e.data.pinned}`); if (heard.length === 2) ok(); };
  });
  try {
    await pinBotRow("b1", true, async () => {});
    await both;
    expect(heard).toEqual(["hold:true", "done:true"]);
  } finally {
    other.close();
  }
});
