// A BOTS PAGE IN A WORKSPACE TAB NOBODY IS LOOKING AT (SPEC §56 WS-50): its
// first poll's "New" rule and a selection made meanwhile (the selected bot
// deleted, the poll's replacement pick) mark nothing read — the mark is held
// and placed when the tab shows the bot (`markShown`, lib/notify). Outside a
// workspace nothing is held.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

const { pollOnce, getState, markShown, cur, select } = await import("./store");
const { setBotsRoot } = await import("../lib/root");

const realFetch = globalThis.fetch;
const w = window as unknown as { parent?: unknown; _fusedTabHidden?: boolean };
const loc = globalThis.location as unknown as { pathname: string };
let wasParent: unknown;
let wasPath = "";

const bot = (id: string, seq: number) => ({
  id,
  name: id,
  status: "idle",
  seq,
  news_seq: seq,
  seen_seq: 1,
  pinned: false,
  events: [{ seq, ts: 10, role: "done", text: "hello" }],
});
function answer(bots: unknown[]): void {
  (globalThis as { fetch: unknown }).fetch = () =>
    Promise.resolve(new Response(JSON.stringify({ ts: 1, usage: null, imessage: null, bots }), { status: 200, headers: { "Content-Type": "application/json" } }));
}

beforeEach(() => {
  wasParent = w.parent;
  wasPath = loc.pathname;
  // A workspace tab: its parent is a host, and the host says it is hidden.
  w.parent = { _fusedWorkspace: {} };
  w._fusedTabHidden = true;
  loc.pathname = "/bots/b1";
  setBotsRoot({ isConnected: true } as unknown as HTMLElement);
});
afterEach(() => {
  w.parent = wasParent;
  delete w._fusedTabHidden;
  loc.pathname = wasPath;
  setBotsRoot(null);
  (globalThis as { fetch: unknown }).fetch = realFetch;
});

describe("a hidden Bots tab", () => {
  test("its first poll marks nothing read; showing the bot places the rule and the mark", async () => {
    // The page's address names b1 (startStore's pick, before any rows).
    select("b1");
    answer([bot("b1", 5), bot("b2", 3)]);
    await pollOnce();
    expect(getState().sel).toBe("b1");
    expect(getState().seen.b1 ?? 1).toBe(1);
    w._fusedTabHidden = false;
    markShown(cur()!);
    expect(getState().seen.b1).toBe(5);
    expect(getState().base.b1).toBeDefined();
  });

  test("the selected bot deleted while hidden: the replacement is selected, not marked read", async () => {
    // b1 (selected, the test above) gone: the poll picks b2.
    answer([bot("b2", 7)]);
    await pollOnce();
    expect(getState().sel).toBe("b2");
    expect(getState().seen.b2 ?? 1).toBe(1);
    w._fusedTabHidden = false;
    loc.pathname = "/bots/b2";
    markShown(cur()!);
    expect(getState().seen.b2).toBe(7);
  });
});
