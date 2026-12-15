// THE HOST'S HALF OF THE BROWSER TABS LIST (apps/browser tabs-feed has the poll). The window's top document runs the
// ONE poll of `GET /api/browser-tabs/tabs` and:
//
//   - hands each change to the browser tab pages in its frames that asked (`watch`), as JSON over the bridge
//     (`browserTabsNow`, event `WS_BROWSER_TABS_EVENT`), so no frame polls for itself;
//   - while the feature is on (`setClaiming`), SURFACES the tabs nobody shows yet (`surfaced === false`): a popup
//     (⌘-click, `target=_blank`, "Open Link in New Tab") and a tab an agent opened with `browser_open`. Which window
//     takes one is browser-lib `claimPlans` (the window hosting a popup's source tab; else the focused window; after a
//     while any window); the server's `claim` lets exactly one window win, and only the winner opens
//     `/browser/<id>` as a strip tab. A claimed tab is surfaced for good: a reload never opens it again.
import { browserRouteOf } from "@apps/browser/routes";
import { claimTab, type BrowserTab } from "@apps/browser/api";
import { claimPlans, type ClaimPlan } from "@apps/browser/browser-lib";
import type { TabsFeed, TabsSnapshot } from "@apps/browser/tabs-feed";
import { WS_BROWSER_TABS_EVENT } from "@platform/lib/workspace-bridge";

export interface BrowserTabsHostDeps {
  feed: TabsFeed;
  /** The URLs of this window's strip tabs. */
  stripUrls(): readonly string[];
  focused(): boolean;
  /** Show tab `tab` in this window's strip (claimed already). */
  open(tab: Pick<BrowserTab, "id" | "title">, how: { after: string | null; active: boolean }): void;
  claim?: (id: string) => Promise<{ claimed: boolean; tab?: BrowserTab }>;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (h: unknown) => void;
  /** Where focus changes are heard (the top window). */
  win?: Pick<Window, "addEventListener" | "removeEventListener">;
}

/** The browser tab ids a strip holds. */
export function hostedBrowserTabs(urls: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const u of urls) {
    const r = browserRouteOf(u.split(/[?#]/, 1)[0]);
    if (r?.kind === "tab") out.add(r.id);
  }
  return out;
}

export function createBrowserTabsHost(deps: BrowserTabsHostDeps) {
  const now = deps.now ?? (() => Date.now());
  const setT = deps.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearT = deps.clearTimeout ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const claim = deps.claim ?? claimTab;
  const watchers = new Set<Window>();
  const seen = new Map<string, number>();
  const asked = new Set<string>();
  let claiming = false;
  let unsubscribe: (() => void) | null = null;
  let timer: unknown = null;
  let disposed = false;

  const tell = () => {
    for (const w of Array.from(watchers)) {
      try {
        if (w.closed) {
          watchers.delete(w);
          continue;
        }
        w.dispatchEvent(new (w as Window & typeof globalThis).Event(WS_BROWSER_TABS_EVENT));
      } catch {
        watchers.delete(w);
      }
    }
  };

  const claimOne = (plan: ClaimPlan, tab: BrowserTab) => {
    asked.add(plan.id);
    claim(plan.id).then(
      (r) => {
        if (disposed || !r?.claimed) return;
        // Never twice: a strip that holds it already (another path opened it) keeps the one it has.
        if (hostedBrowserTabs(deps.stripUrls()).has(plan.id)) return;
        deps.open({ id: plan.id, title: r.tab?.title ?? tab.title }, { after: plan.after, active: plan.active });
      },
      () => {
        // Not reached (offline, a hiccup): free to be asked again at the next look.
        asked.delete(plan.id);
      },
    );
  };

  const look = (s: TabsSnapshot = deps.feed.snapshot()) => {
    if (timer !== null) {
      clearT(timer);
      timer = null;
    }
    if (!claiming || disposed || s.state !== "ok") return;
    const t = now();
    const live = new Set<string>();
    for (const tab of s.tabs) {
      live.add(tab.id);
      if (tab.surfaced === false && !seen.has(tab.id)) seen.set(tab.id, t);
    }
    for (const id of Array.from(seen.keys())) if (!live.has(id)) seen.delete(id);
    const { claim: plans, recheckIn } = claimPlans(s.tabs, {
      hosted: hostedBrowserTabs(deps.stripUrls()),
      focused: deps.focused(),
      now: t,
      seen,
      asked,
    });
    for (const p of plans) {
      const tab = s.tabs.find((x) => x.id === p.id);
      if (tab) claimOne(p, tab);
    }
    if (recheckIn !== null) timer = setT(() => look(), recheckIn);
  };

  const onSnapshot = (s: TabsSnapshot) => {
    tell();
    look(s);
  };

  const sync = () => {
    const want = !disposed && (claiming || watchers.size > 0);
    if (want && !unsubscribe) unsubscribe = deps.feed.subscribe(onSnapshot);
    else if (!want && unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
  };

  const onFocus = () => look();
  deps.win?.addEventListener("focus", onFocus);

  return {
    /** A tab page wants the list (`on`) or no longer does (workspace-bridge `browserTabsWatch`). */
    watch(win: Window, on: boolean) {
      if (on) watchers.add(win);
      else watchers.delete(win);
      sync();
    },
    /** The list as JSON for a frame (workspace-bridge `browserTabsNow`). */
    now(): string | null {
      return JSON.stringify(deps.feed.snapshot());
    },
    /** The feature is on (claim unsurfaced tabs) or off. */
    setClaiming(on: boolean) {
      claiming = on;
      sync();
      look();
    },
    dispose() {
      disposed = true;
      if (timer !== null) clearT(timer);
      timer = null;
      deps.win?.removeEventListener("focus", onFocus);
      watchers.clear();
      sync();
    },
  };
}

export type BrowserTabsHost = ReturnType<typeof createBrowserTabsHost>;
