// A BOTS PAGE IN A WORKSPACE TAB NOBODY IS LOOKING AT (SPEC §56 WS-50): its
// first poll's "New" rule and a selection made meanwhile (the selected bot
// deleted, the poll's replacement pick) mark nothing read — the mark is held
// and placed when the tab shows the bot (`markShown`, lib/notify). Outside a
// workspace nothing is held.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

const { pollOnce, getState, markShown, markSeenAtEnd, cur, select, startStore } = await import("./store");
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
  (globalThis as { fetch: unknown }).fetch = (url: string | URL) =>
    Promise.resolve(
      new Response(
        // The poll reads the experts too (docs/experts.md): none here.
        JSON.stringify(String(url).startsWith("/api/experts") ? [] : { ts: 1, usage: null, imessage: null, bots }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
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

  test("shown at the thread's end: the at-end mark leaves the held rule for markShown", async () => {
    // b2 (selected, read above) gone while hidden: b3 is picked, its mark held from seen 1.
    answer([bot("b3", 9)]);
    await pollOnce();
    expect(getState().sel).toBe("b3");
    // The tab shows: its commit runs Thread's at-end mark BEFORE notify's markShown tick. It must not spend the
    // read mark the rule is placed from (it did: the "New" line never appeared).
    w._fusedTabHidden = false;
    loc.pathname = "/bots/b3";
    markSeenAtEnd("b3", 9);
    expect(getState().seen.b3 ?? 1).toBe(1);
    markShown(cur()!);
    expect(getState().newMark).toEqual({ id: "b3", seq: 1 });
    expect(getState().seen.b3).toBe(9);
    // Nothing held any more: sitting at the end marks read as always.
    answer([bot("b3", 11)]);
    await pollOnce();
    markSeenAtEnd("b3", 11);
    expect(getState().seen.b3).toBe(11);
  });

  test("shown on the bot's Tasks page, then its chat: going to the chat places the held rule", async () => {
    loc.pathname = "/bots/tasks";
    answer([bot("b3", 11)]);
    // The shim's window hears nothing: keep the store's URL listener to call it.
    const win = window as unknown as { addEventListener: (t: string, f: () => void) => void };
    const realAdd = win.addEventListener;
    const heard: Record<string, () => void> = {};
    win.addEventListener = (t, f) => { heard[t] = f; };
    const stop = startStore();
    win.addEventListener = realAdd;
    try {
      await pollOnce();
      // b3 gone while hidden: b4 picked and held.
      answer([bot("b4", 6)]);
      await pollOnce();
      expect(getState().sel).toBe("b4");
      w._fusedTabHidden = false;
      // The tab shows on Tasks (nothing placed: the chat is off screen), then the reader goes to b4's chat.
      expect(getState().seen.b4 ?? 1).toBe(1);
      loc.pathname = "/bots/b4";
      heard["fused:urlchange"]();
      expect(getState().newMark).toEqual({ id: "b4", seq: 1 });
      expect(getState().seen.b4).toBe(6);
    } finally { stop(); }
  });
});
