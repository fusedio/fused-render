// THE BROWSER TABS LIST, ONE LONG-POLL PER WINDOW. Every browser tab page and the workspace host read the same list
// (`GET /api/browser-tabs/tabs` → {tabs, engine, rev}); its changes come from ONE loop that long-polls
// `?since=<rev>&wait=25` on the registry-wide revision. One poll per mounted tab page held one of WebKit's six
// sockets per host each, shared by every window of the app, and a handful of browser tabs starved everything else
// (platform/lib/sharedLongPoll's header has the measurement).
//
// Who runs the loop:
//   - the workspace HOST runs this document's feed (shell/workspace/browser-tabs-host) and hands it to its tab frames
//     as plain data over the bridge (`browserTabsWatch` / `browserTabsNow`, event `WS_BROWSER_TABS_EVENT`): a tab
//     page in a frame never polls for itself (`useBrowserTabsList`);
//   - a page with no host (opened on its own) runs its own feed.
// The held request goes through `sharedLongPollFetch`, so windows at the same revision share one socket app-wide.
// The loop is paused while the document is hidden (the held request is dropped, the socket freed) and asks again
// at once when it is shown. A 404 is the feature switched off.
import { useEffect, useState } from "react";
import { sharedLongPollFetch } from "@platform/lib/sharedLongPoll";
import { WS_BROWSER_TABS_EVENT, workspaceHost } from "@platform/lib/workspace-bridge";
import { TABS_URL, type BrowserEngine, type BrowserTab, type TabsList } from "./api";
import { pollBackoffMs } from "./browser-lib";

/** How long the server holds a poll (at most 25 s). */
export const TABS_WAIT_S = 25;

/** What the feed knows: `loading` before the first answer, `ok`, `lost` after two failures in a row (the last good
 *  list stays), `off` when the feature is switched off (404). */
export interface TabsSnapshot {
  state: "loading" | "ok" | "lost" | "off";
  tabs: BrowserTab[];
  engine: BrowserEngine | null;
  rev: number | null;
}

export const EMPTY_SNAPSHOT: TabsSnapshot = { state: "loading", tabs: [], engine: null, rev: null };

export interface TabsFeedEnv {
  /** A short GET (the first read, no `since`). */
  fetchNow(url: string, signal: AbortSignal): Promise<Response>;
  /** The held GET (`since` + `wait`); shared across documents in the browser. */
  fetchHeld(url: string, signal: AbortSignal): Promise<Response>;
  hidden(): boolean;
  /** Call `cb` on every visibility change; returns the unsubscribe. */
  onVisibility(cb: () => void): () => void;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  now(): number;
}

export interface TabsFeed {
  snapshot(): TabsSnapshot;
  /** Hear every new snapshot; the loop runs while anyone listens. Returns the unsubscribe. */
  subscribe(listener: (s: TabsSnapshot) => void): () => void;
  /** Ask again now (a held request is dropped and re-sent). */
  poke(): void;
}

export function createTabsFeed(env: TabsFeedEnv): TabsFeed {
  let snap: TabsSnapshot = EMPTY_SNAPSHOT;
  const listeners = new Set<(s: TabsSnapshot) => void>();
  let run: AbortController | null = null;
  // The current request or pause; aborted to re-ask at once (shown again, a poke) without ending the loop.
  let step: AbortController | null = null;
  let offVisibility: (() => void) | null = null;

  const set = (next: TabsSnapshot) => {
    snap = next;
    for (const l of Array.from(listeners)) {
      try {
        l(snap);
      } catch {
        /* one listener's failure is not the feed's */
      }
    }
  };

  const loop = async (stop: AbortSignal) => {
    let rev: number | null = null;
    let fails = 0;
    while (!stop.aborted) {
      step = new AbortController();
      const ctl = step;
      const onStop = () => ctl.abort();
      stop.addEventListener("abort", onStop, { once: true });
      try {
        if (env.hidden()) {
          // Parked until shown (the visibility listener aborts this pause).
          await env.sleep(3_600_000, ctl.signal);
          continue;
        }
        const began = env.now();
        const res =
          rev === null
            ? await env.fetchNow(TABS_URL, ctl.signal)
            : await env.fetchHeld(`${TABS_URL}?since=${rev}&wait=${TABS_WAIT_S}`, ctl.signal);
        if (stop.aborted) return;
        if (res.status === 404) {
          fails = 0;
          rev = null;
          set({ state: "off", tabs: [], engine: null, rev: null });
          await env.sleep(pollBackoffMs(5), ctl.signal);
          continue;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as Partial<TabsList> | null;
        if (stop.aborted) return;
        if (!data || !Array.isArray(data.tabs) || typeof data.rev !== "number") throw new Error("bad list");
        fails = 0;
        const same = rev === data.rev;
        rev = data.rev;
        set({ state: "ok", tabs: data.tabs, engine: data.engine ?? null, rev: data.rev });
        // A server that answers at once with nothing new must not be asked again at once.
        if (same && env.now() - began < 500) await env.sleep(1000, ctl.signal);
      } catch {
        if (stop.aborted) return;
        // Dropped on purpose (hidden, a poke): ask again straight away.
        if (ctl.signal.aborted) continue;
        fails += 1;
        if (fails >= 2 && snap.state !== "lost") set({ ...snap, state: "lost" });
        await env.sleep(pollBackoffMs(fails), ctl.signal);
      } finally {
        stop.removeEventListener("abort", onStop);
      }
    }
  };

  const start = () => {
    if (run) return;
    run = new AbortController();
    // Hidden: drop the held request (its socket is freed); shown: wake the parked loop.
    offVisibility = env.onVisibility(() => step?.abort());
    void loop(run.signal);
  };

  const stop = () => {
    run?.abort();
    run = null;
    step = null;
    offVisibility?.();
    offVisibility = null;
  };

  return {
    snapshot: () => snap,
    subscribe(listener) {
      listeners.add(listener);
      start();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) stop();
      };
    },
    poke() {
      step?.abort();
    },
  };
}

function sleepFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

let feed: TabsFeed | null = null;

/** This document's feed (built on first use). */
export function browserTabsFeed(): TabsFeed {
  if (!feed) {
    feed = createTabsFeed({
      fetchNow: (url, signal) => fetch(url, { signal, cache: "no-store" }),
      fetchHeld: (url, signal) => sharedLongPollFetch(url, { signal }),
      hidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
      onVisibility: (cb) => {
        if (typeof document === "undefined") return () => {};
        document.addEventListener("visibilitychange", cb);
        return () => document.removeEventListener("visibilitychange", cb);
      },
      sleep: sleepFor,
      now: () => Date.now(),
    });
  }
  return feed;
}

/** A snapshot that crossed from another document as JSON: checked, never trusted for shape. */
export function parseSnapshot(json: string | null | undefined): TabsSnapshot | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json) as Partial<TabsSnapshot> | null;
    if (!v || !Array.isArray(v.tabs) || !["loading", "ok", "lost", "off"].includes(v.state as string)) return null;
    return { state: v.state as TabsSnapshot["state"], tabs: v.tabs, engine: v.engine ?? null, rev: typeof v.rev === "number" ? v.rev : null };
  } catch {
    return null;
  }
}

/** The list for a page: from the workspace host's feed when this page sits in one of its tab frames (no poll of its
 *  own), else from this document's own feed. */
export function useBrowserTabsList(): TabsSnapshot {
  const [snap, setSnap] = useState<TabsSnapshot>(EMPTY_SNAPSHOT);
  useEffect(() => {
    const host = workspaceHost();
    if (host?.browserTabsWatch && host.browserTabsNow) {
      const read = () => {
        try {
          const next = parseSnapshot(host.browserTabsNow?.());
          if (next) setSnap(next);
        } catch {
          /* host going away */
        }
      };
      window.addEventListener(WS_BROWSER_TABS_EVENT, read);
      try {
        host.browserTabsWatch(window, true);
      } catch {
        /* host going away */
      }
      read();
      return () => {
        window.removeEventListener(WS_BROWSER_TABS_EVENT, read);
        try {
          host.browserTabsWatch?.(window, false);
        } catch {
          /* host gone */
        }
      };
    }
    const own = browserTabsFeed();
    setSnap(own.snapshot());
    return own.subscribe(setSnap);
  }, []);
  return snap;
}
