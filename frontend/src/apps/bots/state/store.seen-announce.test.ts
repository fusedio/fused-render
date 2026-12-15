// A MARK THAT CLEARED A BOT'S DOT IS ANNOUNCED ONLY ONCE IT IS ON THE SERVER
// (D1687, Bugbot on #2996). One read-mark POST is in flight per bot; a mark
// that clears news while an earlier one (merely following a running bot's seq)
// is still open waits as the follow-up. The earlier POST landing must not
// announce — the other documents would re-ask and still read the bot unread —
// the follow-up that carries the clearing seq does.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, beforeAll, expect, test } from "bun:test";

// The shim's window hears nothing; this test counts the announce event on it.
const w = window as unknown as Record<string, unknown> & { parent?: unknown; _fusedTabHidden?: boolean };
const real = { add: w.addEventListener, remove: w.removeEventListener, dispatch: w.dispatchEvent, parent: w.parent };
const bus = new EventTarget();
w.addEventListener = bus.addEventListener.bind(bus);
w.removeEventListener = bus.removeEventListener.bind(bus);
w.dispatchEvent = bus.dispatchEvent.bind(bus);

const { pollOnce, markSeen, getState } = await import("./store");
const { BOTS_CHANGED_EVENT } = await import("@platform/lib/botsPulse");

const realFetch = globalThis.fetch;
let bots: unknown[] = [];
const posts: { seq: number; land: () => void }[] = [];
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
let announced = 0;
const count = () => { announced++; };

beforeAll(() => {
  // A workspace tab nobody is looking at: the poll places no mark of its own, so every mark here is the test's.
  w.parent = { _fusedWorkspace: {} };
  w._fusedTabHidden = true;
  bus.addEventListener(BOTS_CHANGED_EVENT, count);
  (globalThis as { fetch: unknown }).fetch = (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith("/seen")) {
      const { seq } = JSON.parse(String(init?.body)) as { seq: number };
      return new Promise<Response>((ok) => posts.push({ seq, land: () => ok(json({ ok: true, seen_seq: seq })) }));
    }
    return Promise.resolve(json(u.startsWith("/api/experts") ? [] : { ts: 1, usage: null, imessage: null, bots }));
  };
});
afterAll(() => {
  bus.removeEventListener(BOTS_CHANGED_EVENT, count);
  (globalThis as { fetch: unknown }).fetch = realFetch;
  w.addEventListener = real.add;
  w.removeEventListener = real.remove;
  w.dispatchEvent = real.dispatch;
  w.parent = real.parent;
  delete w._fusedTabHidden;
});

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((ok) => setTimeout(ok, 0)); };
const bot = (seq: number, news_seq: number) => ({
  id: "b1", name: "b1", status: "running", seq, news_seq, seen_seq: 3, pinned: false,
  events: [{ seq, ts: 10, role: "done", text: "hello" }],
});

test("the in-flight mark landing does not announce; the queued clearing mark does, once it lands", async () => {
  // Read up to its news (3); the running bot's seq moves on to 5 — following it is no news.
  bots = [bot(5, 3)];
  await pollOnce();
  markSeen("b1", 5);
  expect(posts.map((p) => p.seq)).toEqual([5]);

  // News at 8 while the 5 is still open: reading it clears the dot, and queues behind the 5.
  bots = [bot(8, 8)];
  await pollOnce();
  markSeen("b1", 8);
  expect(getState().seen.b1).toBe(8);
  expect(posts.length).toBe(1);

  // The 5 lands: the 8 is not on the server yet, so nobody is told to re-ask.
  posts[0].land();
  await settle();
  expect(announced).toBe(0);
  expect(posts.map((p) => p.seq)).toEqual([5, 8]);

  // The 8 lands: now the others hear it.
  posts[1].land();
  await settle();
  expect(announced).toBe(1);
});
