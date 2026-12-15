import { describe, expect, test } from "bun:test";
import { createBrowserTabsHost, hostedBrowserTabs } from "./browser-tabs-host";
import type { TabsFeed, TabsSnapshot } from "@apps/browser/tabs-feed";
import type { BrowserTab } from "@apps/browser/api";

function fakeFeed() {
  let snap: TabsSnapshot = { state: "loading", tabs: [], engine: null, rev: null };
  const listeners = new Set<(s: TabsSnapshot) => void>();
  const feed: TabsFeed = {
    snapshot: () => snap,
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    poke() {},
  };
  return {
    feed,
    listeners,
    push(tabs: Partial<BrowserTab>[], rev = 1) {
      snap = { state: "ok", tabs: tabs as BrowserTab[], engine: { usable: true, reason: "" }, rev };
      for (const l of Array.from(listeners)) l(snap);
    },
  };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

function setup(opts: { strip?: string[]; focused?: boolean; claimed?: (id: string) => boolean } = {}) {
  const f = fakeFeed();
  const strip = [...(opts.strip ?? ["/home"])];
  const opened: { id: string; title: string; after: string | null; active: boolean }[] = [];
  const claims: string[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const host = createBrowserTabsHost({
    feed: f.feed,
    stripUrls: () => strip,
    focused: () => opts.focused ?? false,
    open: (tab, how) => {
      opened.push({ id: tab.id, title: tab.title, ...how });
      strip.push(`/browser/${tab.id}`);
    },
    claim: async (id) => {
      claims.push(id);
      const won = opts.claimed ? opts.claimed(id) : true;
      return won ? { claimed: true, tab: { id, title: "Claimed " + id } as BrowserTab } : { claimed: false };
    },
    now: () => 0,
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeout: () => {},
  });
  return { f, host, strip, opened, claims, timers };
}

describe("the host's browser tabs list", () => {
  test("strip URLs name the browser tabs they hold", () => {
    expect(Array.from(hostedBrowserTabs(["/home", "/browser/bt_0123456789ab", "/browser/new", "/browser/bt_aaaaaaaaaaaa?x=1"]))).toEqual([
      "bt_0123456789ab",
      "bt_aaaaaaaaaaaa",
    ]);
  });

  test("polls only while claiming or watched", () => {
    const s = setup();
    expect(s.f.listeners.size).toBe(0);
    s.host.setClaiming(true);
    expect(s.f.listeners.size).toBe(1);
    s.host.setClaiming(false);
    expect(s.f.listeners.size).toBe(0);
    const win = { closed: false, dispatchEvent: () => true, Event } as unknown as Window;
    s.host.watch(win, true);
    expect(s.f.listeners.size).toBe(1);
    s.host.watch(win, false);
    expect(s.f.listeners.size).toBe(0);
  });

  test("tells watching frames and hands them the list as JSON", () => {
    const s = setup();
    let told = 0;
    const win = { closed: false, dispatchEvent: () => ++told, Event } as unknown as Window;
    s.host.watch(win, true);
    s.f.push([{ id: "bt_000000000001" }], 4);
    expect(told).toBe(1);
    expect(JSON.parse(s.host.now()!)).toMatchObject({ state: "ok", rev: 4, tabs: [{ id: "bt_000000000001" }] });
  });

  test("a popup of a tab this window shows: claimed and opened next to it, shown; never twice", async () => {
    const s = setup({ strip: ["/home", "/browser/bt_00000000000a"] });
    s.host.setClaiming(true);
    const popup = { id: "bt_00000000000b", source: "bt_00000000000a", surfaced: false, title: "Popup" };
    s.f.push([popup]);
    await flush();
    expect(s.opened).toEqual([{ id: "bt_00000000000b", title: "Claimed bt_00000000000b", after: "bt_00000000000a", active: true }]);
    // The server has not caught up yet: the same list again changes nothing.
    s.f.push([popup], 2);
    await flush();
    expect(s.claims).toEqual(["bt_00000000000b"]);
    expect(s.opened.length).toBe(1);
  });

  test("an agent's tab: the focused window claims it and opens it in the background", async () => {
    const s = setup({ focused: true });
    s.host.setClaiming(true);
    s.f.push([{ id: "bt_00000000000c", source: null, surfaced: false, title: "" }]);
    await flush();
    expect(s.opened).toEqual([{ id: "bt_00000000000c", title: "Claimed bt_00000000000c", after: null, active: false }]);
  });

  test("another window won the claim: nothing opens here", async () => {
    const s = setup({ focused: true, claimed: () => false });
    s.host.setClaiming(true);
    s.f.push([{ id: "bt_00000000000d", source: null, surfaced: false }]);
    await flush();
    expect(s.claims).toEqual(["bt_00000000000d"]);
    expect(s.opened).toEqual([]);
  });

  test("not focused: a recheck is scheduled for when any window may take it", async () => {
    const s = setup({ focused: false });
    s.host.setClaiming(true);
    s.f.push([{ id: "bt_00000000000e", source: null, surfaced: false }]);
    await flush();
    expect(s.claims).toEqual([]);
    expect(s.timers.length).toBe(1);
  });

  test("feature off: surfaced or not, nothing is claimed", async () => {
    const s = setup({ focused: true });
    const win = { closed: false, dispatchEvent: () => true, Event } as unknown as Window;
    s.host.watch(win, true);
    s.f.push([{ id: "bt_00000000000f", source: null, surfaced: false }]);
    await flush();
    expect(s.claims).toEqual([]);
  });
});
