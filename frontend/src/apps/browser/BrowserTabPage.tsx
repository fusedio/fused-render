// /browser/<tab id> — ONE NATIVE BROWSER TAB (fused_render/browser_tabs). This page is an ordinary workspace tab: it
// draws the tab's chrome (back, forward, reload or stop, the address bar, the profile chip, who drives it) and under
// it an EMPTY box. In the desktop app the window covers that box with the real Chromium view: the page tells the
// workspace host where the box is (platform/lib/workspace-bridge `reportBrowserPlace`), and the host — which knows
// which tab is shown and what of the shell floats over the frames — tells the native side
// (shell/workspace/browser-place-host). The web page's URL is state of the tab, read from the API, never this
// page's address.
//
// The tab's state is long-polled (`GET /api/browser-tabs/tabs/<id>?since=<rev>&wait=25`), with a growing pause after
// failures (browser-lib `pollBackoffMs`); everything stops on unmount. The page has a plain answer for each state it
// can be in: the feature off, no engine here (outside the desktop app on Apple Silicon — the page's URL with "Open in
// your browser"), loading, a tab closed elsewhere (or from the strip: "Open again" from what this page last saw),
// a stored tab whose view is gone (after a restart: reopened at its last URL), a profile still unlocking, a load that
// failed, and lost contact with the app.
//
// /browser/new makes a tab: the only profile, or the one asked for (`?profile=`), else a pick among several; with
// none, a profile called "Personal" first. Then the page replaces its own address with the tab's.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, Bot, ExternalLink, RotateCw, UserRound, X } from "lucide-react";
import { Button } from "@platform/shadcn/ui/button";
import { Input } from "@platform/shadcn/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@platform/shadcn/ui/popover";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@platform/shadcn/ui/empty";
import { useDocumentTitle } from "@platform/lib/hooks";
import { navigateUrl } from "@platform/lib/router";
import { addressTarget, showUrl } from "@platform/lib/url-bar";
import { browserNativeHere, reportBrowserPlace } from "@platform/lib/workspace-bridge";
import { useBrowserTabsFeature } from "@platform/lib/browser-tabs-flag";
import { useExperts } from "@platform/lib/experts";
import {
  createProfile,
  createTab,
  FIRST_PROFILE_NAME,
  getTab,
  listProfiles,
  navigateTab,
  statusOf,
  tabAction,
  type BrowserEngine,
  type BrowserProfile,
  type BrowserTab,
  type TabAction,
} from "./api";
import { agentName, browserTabLabel, driverView, newTabPlan, pollBackoffMs } from "./browser-lib";
import { browserRouteOf, browserTabUrl } from "./routes";

/** Where the Profiles settings row lives (shell/settings registry `browser-profiles`). */
export const PROFILES_SETTINGS_URL = "/preferences?tab=features&s=browser-profiles";

const NO_ENGINE_TITLE = "Browser tabs need the Fused desktop app on an Apple Silicon Mac";

// ---- what this page last saw of each tab, so a closed one can be opened again ----------------------------------
const MEMO_KEY = "fused.browserTabs.seen";
const MEMO_MAX = 50;
interface Seen {
  profile: string;
  url: string;
  title: string;
  at: number;
}
function readSeen(): Record<string, Seen> {
  try {
    const v = JSON.parse(localStorage.getItem(MEMO_KEY) || "{}") as unknown;
    return v && typeof v === "object" ? (v as Record<string, Seen>) : {};
  } catch {
    return {};
  }
}
function remember(t: BrowserTab) {
  try {
    const all = readSeen();
    all[t.id] = { profile: t.profile, url: t.url, title: t.title, at: Date.now() };
    const keep = Object.entries(all)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, MEMO_MAX);
    localStorage.setItem(MEMO_KEY, JSON.stringify(Object.fromEntries(keep)));
  } catch {
    /* storage full or off: a closed tab just cannot offer "Open again" */
  }
}

function openOutside(url: string) {
  window.open(url, "_blank", "noopener");
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = window.setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      window.clearTimeout(t);
      resolve();
    });
  });
}

// ---- the box the native view covers -------------------------------------------------------------------------------

/** Tell the host where `box` is (or that nothing is wanted), again on every resize, scroll or layout change, at most
 *  once per frame; withdrawn on unmount. Answers whether this window shows the view (null before the first report). */
function useNativePlace(id: string | null, want: boolean, box: React.RefObject<HTMLDivElement | null>): boolean | null {
  const [shown, setShown] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    if (!id) return;
    let raf = 0;
    const send = () => {
      raf = 0;
      const el = box.current;
      const r = want && el ? el.getBoundingClientRect() : null;
      const ok = reportBrowserPlace(id, r && r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null);
      setShown((was) => (was === ok ? was : ok));
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(send);
    };
    send();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    if (box.current) ro?.observe(box.current);
    window.addEventListener("resize", schedule);
    document.addEventListener("scroll", schedule, true);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener("resize", schedule);
      document.removeEventListener("scroll", schedule, true);
      reportBrowserPlace(id, null);
    };
  }, [id, want, box]);
  return shown;
}

// ---- pieces -------------------------------------------------------------------------------------------------------

function Notice({ title, children, actions }: { title: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <Empty className="h-full">
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        {children && <EmptyDescription>{children}</EmptyDescription>}
      </EmptyHeader>
      {actions && <EmptyContent className="flex-row flex-wrap justify-center gap-2">{actions}</EmptyContent>}
    </Empty>
  );
}

function OpenOutsideButton({ url }: { url: string }) {
  if (!/^https?:\/\//i.test(url)) return null;
  return (
    <Button variant="outline" size="sm" onClick={() => openOutside(url)}>
      <ExternalLink aria-hidden="true" />
      Open in your browser
    </Button>
  );
}

/** The page's URL, shown where the view would be when it cannot be. */
function UrlLine({ url }: { url: string }) {
  const shown = showUrl(url);
  return shown ? <span className="block max-w-md truncate font-mono text-xs" title={shown}>{shown}</span> : null;
}

function ProfileChip({
  profile,
  experts,
  onOpenChange,
}: {
  profile: BrowserProfile | null;
  experts: readonly { id: string; name: string }[];
  onOpenChange: (open: boolean) => void;
}) {
  const name = profile?.name || "Profile";
  const sites = profile?.sites ?? [];
  const grants = profile?.grants ?? [];
  return (
    <Popover onOpenChange={(open) => onOpenChange(open)}>
      <PopoverTrigger
        render={
          <Button variant="ghost" size="sm" className="max-w-40 text-muted-foreground" title={`Profile: ${name}`}>
            <UserRound aria-hidden="true" />
            <span className="truncate">{name}</span>
          </Button>
        }
      />
      <PopoverContent align="end" className="w-64">
        <div className="text-sm font-medium">Profile: {name}</div>
        <div className="text-xs text-muted-foreground">
          {sites.length === 0
            ? "Signed in to no sites yet."
            : `Signed in to ${sites.slice(0, 3).join(", ")}${sites.length > 3 ? ` and ${sites.length - 3} more` : ""}.`}
        </div>
        <div className="text-xs text-muted-foreground">
          {grants.length === 0
            ? "No agent may use it."
            : `Agents allowed: ${grants.map((g) => agentName(g, experts)).join(", ")}.`}
        </div>
        <Button variant="outline" size="sm" className="self-start" onClick={() => void navigateUrl(PROFILES_SETTINGS_URL)}>
          Manage profiles
        </Button>
      </PopoverContent>
    </Popover>
  );
}

function Chrome({
  tab,
  profile,
  experts,
  usable,
  onAction,
  onNavigate,
  onChipOpenChange,
}: {
  tab: BrowserTab | null;
  profile: BrowserProfile | null;
  experts: readonly { id: string; name: string }[];
  /** The tab can take the reader's input now (live, the engine usable, nobody else driving). */
  usable: boolean;
  onAction: (a: TabAction) => void;
  onNavigate: (url: string) => void;
  onChipOpenChange: (open: boolean) => void;
}) {
  const field = useRef<HTMLInputElement | null>(null);
  const url = tab?.url ?? "";
  // The bar shows the page's URL unless the reader is typing in it.
  useLayoutEffect(() => {
    const f = field.current;
    if (f && document.activeElement !== f) f.value = showUrl(url);
  }, [url]);
  const driver = driverView(tab);
  const agentDrives = driver?.kind === "agent";
  const canAct = usable && !agentDrives;
  return (
    <div className="flex flex-none items-center gap-1 border-b border-border px-2 py-1.5">
      <Button variant="ghost" size="icon-sm" aria-label="Back" title="Back" disabled={!canAct || !tab?.can_back} onClick={() => onAction("back")}>
        <ArrowLeft aria-hidden="true" />
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label="Forward" title="Forward" disabled={!canAct || !tab?.can_forward} onClick={() => onAction("forward")}>
        <ArrowRight aria-hidden="true" />
      </Button>
      {tab?.loading ? (
        <Button variant="ghost" size="icon-sm" aria-label="Stop" title="Stop" disabled={!canAct} onClick={() => onAction("stop")}>
          <X aria-hidden="true" />
        </Button>
      ) : (
        <Button variant="ghost" size="icon-sm" aria-label="Reload" title="Reload" disabled={!canAct} onClick={() => onAction("reload")}>
          <RotateCw aria-hidden="true" />
        </Button>
      )}
      <Input
        ref={field}
        aria-label="Address"
        className="mx-1 h-7 flex-1"
        placeholder={agentDrives ? "Take over to navigate" : "Search or enter an address"}
        disabled={!canAct}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        onFocus={(e) => e.currentTarget.select()}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter" && !e.repeat) {
            const target = addressTarget(e.currentTarget.value);
            if (target) {
              onNavigate(target);
              e.currentTarget.blur();
            }
          } else if (e.key === "Escape") {
            e.currentTarget.value = showUrl(url);
            e.currentTarget.blur();
          }
        }}
      />
      {driver && (
        <span className="flex flex-none items-center gap-1.5 pl-1 text-xs text-muted-foreground">
          <Bot aria-hidden="true" className="size-3.5" />
          <span className="max-w-40 truncate">
            {driver.kind === "agent" ? `${agentName(driver.agent, experts)} is driving` : "You're driving"}
          </span>
          <Button variant="outline" size="sm" onClick={() => onAction(driver.kind === "agent" ? "take-over" : "hand-back")}>
            {driver.kind === "agent" ? "Take over" : "Hand back"}
          </Button>
        </span>
      )}
      <ProfileChip profile={profile} experts={experts} onOpenChange={onChipOpenChange} />
    </div>
  );
}

// ---- one tab ------------------------------------------------------------------------------------------------------

function BrowserTabView({ id }: { id: string }) {
  const [tab, setTab] = useState<BrowserTab | null>(null);
  const [gone, setGone] = useState(false);
  const [lost, setLost] = useState(false);
  const [engine, setEngine] = useState<BrowserEngine | null>(null);
  const [profiles, setProfiles] = useState<BrowserProfile[]>([]);
  const [chipOpen, setChipOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [native] = useState(browserNativeHere);
  const experts = useExperts();
  const box = useRef<HTMLDivElement | null>(null);

  // The state, long-polled.
  useEffect(() => {
    const ac = new AbortController();
    let rev: number | undefined;
    let fails = 0;
    void (async () => {
      while (!ac.signal.aborted) {
        const began = Date.now();
        try {
          const t = await getTab(id, rev === undefined ? { signal: ac.signal } : { since: rev, wait: 25, signal: ac.signal });
          if (ac.signal.aborted) return;
          fails = 0;
          setLost(false);
          setGone(false);
          const same = rev === t.rev;
          rev = t.rev;
          setTab(t);
          remember(t);
          // A server that answers at once with nothing new must not be asked again at once.
          if (same && Date.now() - began < 500) await sleep(1000, ac.signal);
        } catch (e) {
          if (ac.signal.aborted) return;
          if (statusOf(e) === 404) {
            setGone(true);
            setTab(null);
            return;
          }
          fails += 1;
          if (fails >= 2) setLost(true);
          await sleep(pollBackoffMs(fails), ac.signal);
        }
      }
    })();
    return () => ac.abort();
  }, [id]);

  // The profiles (the chip, a profile still unlocking) and whether the engine can run here.
  const profileId = tab?.profile ?? null;
  const loadProfiles = useCallback(() => {
    listProfiles()
      .then((r) => {
        setProfiles(r.profiles);
        setEngine(r.engine);
      })
      .catch(() => {
        /* the tab's own poll says when the app is unreachable */
      });
  }, []);
  useEffect(loadProfiles, [loadProfiles, profileId]);
  const profile = profiles.find((p) => p.id === profileId) ?? null;
  const unlocking = !!profile?.sealed && !!tab?.live;
  // While its profile unlocks, look again every two seconds.
  useEffect(() => {
    if (!unlocking) return;
    const t = window.setInterval(loadProfiles, 2000);
    return () => window.clearInterval(t);
  }, [unlocking, loadProfiles]);

  const usableHere = !!engine?.usable && native;
  // A stored tab whose view is gone (a restart, a close from the strip): opened again at its last URL, once.
  const reopened = useRef(false);
  useEffect(() => {
    if (!tab || tab.live || !usableHere || reopened.current) return;
    reopened.current = true;
    navigateTab(id, tab.url || "about:blank").catch((e: unknown) => setActionError((e as Error).message || "Could not open this tab again."));
  }, [tab, usableHere, id]);

  const act = (a: TabAction) => {
    setActionError(null);
    tabAction(id, a).catch((e: unknown) => setActionError((e as Error).message || "That did not work."));
  };
  const go = (url: string) => {
    setActionError(null);
    navigateTab(id, url).catch((e: unknown) => setActionError((e as Error).message || "Could not open that address."));
  };

  const seen = gone ? readSeen()[id] : undefined;
  useDocumentTitle(browserTabLabel(tab ?? (seen ? { title: seen.title, url: seen.url } : null)));

  const showsPage = !!tab && tab.live && usableHere && !unlocking && !gone;
  useNativePlace(id, showsPage && !chipOpen, box);

  let body: ReactNode = null;
  if (gone) {
    body = (
      <Notice
        title="This browser tab is closed"
        actions={
          seen && (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  createTab(seen.profile, seen.url || undefined)
                    .then((t) => {
                      remember(t);
                      void navigateUrl(browserTabUrl(t.id), { replace: true });
                    })
                    .catch((e: unknown) => setActionError((e as Error).message || "Could not open it again."));
                }}
              >
                Open again
              </Button>
              <OpenOutsideButton url={seen.url} />
            </>
          )
        }
      >
        {seen ? <UrlLine url={seen.url} /> : "It was closed here or in another window."}
      </Notice>
    );
  } else if (engine && !engine.usable) {
    body = (
      <Notice title={NO_ENGINE_TITLE} actions={tab && <OpenOutsideButton url={tab.url} />}>
        {engine.reason && engine.reason !== NO_ENGINE_TITLE ? <span className="block">{engine.reason}</span> : null}
        {tab && <UrlLine url={tab.url} />}
      </Notice>
    );
  } else if (engine && !native) {
    body = (
      <Notice title="This tab shows only in the Fused desktop app window" actions={tab && <OpenOutsideButton url={tab.url} />}>
        {tab && <UrlLine url={tab.url} />}
      </Notice>
    );
  } else if (!tab || !engine) {
    body = <Notice title="Loading…" />;
  } else if (!tab.live) {
    body = <Notice title="Opening…">{<UrlLine url={tab.url} />}</Notice>;
  } else if (unlocking) {
    body = <Notice title={`Unlocking ${profile?.name || "the profile"}…`}>Its sign-ins are encrypted until a tab opens.</Notice>;
  }

  const band = actionError
    ? actionError
    : tab?.error
      ? `This page did not load: ${tab.error}`
      : lost
        ? "Lost contact with the app. Trying again…"
        : null;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <Chrome
        tab={tab}
        profile={profile}
        experts={experts}
        usable={showsPage}
        onAction={act}
        onNavigate={go}
        onChipOpenChange={setChipOpen}
      />
      {band && (
        <div role="status" className="flex-none border-b border-border px-3 py-1 text-xs text-muted-foreground">
          {band}
        </div>
      )}
      {/* THE BOX: empty while the native view covers it; the states draw in it otherwise. */}
      <div ref={box} className="relative min-h-0 flex-1" data-browser-box="">
        {body}
      </div>
    </div>
  );
}

// ---- a new tab ----------------------------------------------------------------------------------------------------

function NewBrowserTab({ asked }: { asked: string | null }) {
  const [engine, setEngine] = useState<BrowserEngine | null>(null);
  const [profiles, setProfiles] = useState<BrowserProfile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [native] = useState(browserNativeHere);
  const started = useRef(false);
  useDocumentTitle("New browser tab");

  const open = useCallback((pid: string) => {
    setBusy(true);
    setError(null);
    createTab(pid)
      .then((t) => {
        remember(t);
        void navigateUrl(browserTabUrl(t.id), { replace: true });
      })
      .catch((e: unknown) => {
        setBusy(false);
        setError((e as Error).message || "Could not open a browser tab.");
      });
  }, []);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    listProfiles()
      .then(async (r) => {
        setEngine(r.engine);
        setProfiles(r.profiles);
        if (!r.engine.usable || !native) return;
        const plan = newTabPlan(r.profiles, asked);
        if (plan.kind === "use") open(plan.profile);
        else if (plan.kind === "make-first") {
          setBusy(true);
          const p = await createProfile(FIRST_PROFILE_NAME);
          setProfiles([p]);
          open(p.id);
        }
      })
      .catch((e: unknown) => {
        setBusy(false);
        setError((e as Error).message || "Could not reach the app.");
      });
  }, [asked, native, open]);

  let body: ReactNode;
  if (error) {
    body = <Notice title="Could not open a browser tab">{error}</Notice>;
  } else if (!engine || profiles === null || busy) {
    body = <Notice title="Opening a browser tab…" />;
  } else if (!engine.usable) {
    body = <Notice title={NO_ENGINE_TITLE}>{engine.reason && engine.reason !== NO_ENGINE_TITLE ? engine.reason : null}</Notice>;
  } else if (!native) {
    body = <Notice title="Browser tabs show only in the Fused desktop app window" />;
  } else {
    body = (
      <Notice
        title="Open a browser tab in"
        actions={
          <div className="flex flex-col items-stretch gap-2">
            {profiles.map((p) => (
              <Button key={p.id} variant="outline" onClick={() => open(p.id)}>
                <UserRound aria-hidden="true" />
                <span className="truncate">{p.name}</span>
                {p.open > 0 && <span className="text-xs text-muted-foreground">{p.open} open</span>}
              </Button>
            ))}
            <Button variant="link" size="sm" onClick={() => void navigateUrl(PROFILES_SETTINGS_URL)}>
              Manage profiles
            </Button>
          </div>
        }
      >
        Each profile keeps its own sign-ins.
      </Notice>
    );
  }
  return <div className="flex h-full min-h-0 flex-1 flex-col bg-background">{body}</div>;
}

// ---- the route ----------------------------------------------------------------------------------------------------

export default function BrowserTabPage({ path, search }: { path: string; search: string }) {
  const on = useBrowserTabsFeature();
  const route = browserRouteOf(path, search);
  if (on === null) return null;
  if (!on) {
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
        <Notice
          title="Browser tabs are off"
          actions={
            <Button variant="outline" size="sm" onClick={() => void navigateUrl("/preferences?tab=features&s=browser-tabs")}>
              Open Experimental flags
            </Button>
          }
        >
          Turn them on under Preferences › Experimental flags.
        </Notice>
      </div>
    );
  }
  if (!route || route.kind === "unknown") {
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
        <Notice title="There is no browser tab at this address" />
      </div>
    );
  }
  if (route.kind === "new") return <NewBrowserTab asked={route.profile} />;
  return <BrowserTabView key={route.id} id={route.id} />;
}
