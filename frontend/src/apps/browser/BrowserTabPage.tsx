// /browser/<tab id> — ONE NATIVE BROWSER TAB (fused_render/browser_tabs). This page is an ordinary workspace tab: it
// draws the tab's chrome (back, forward, reload or stop, the address bar, the profile chip, who drives it) and under
// it an EMPTY box. In the desktop app the window covers that box with the real Chromium view: the page tells the
// workspace host where the box is (platform/lib/workspace-bridge `reportBrowserPlace`), and the host — which knows
// which tab is shown and what of the shell floats over the frames — tells the native side
// (shell/workspace/browser-place-host). The web page's URL is state of the tab, read from the API, never this
// page's address.
//
// The tab's state comes from the window's ONE poll of the browser tabs list (tabs-feed `useBrowserTabsList`: the
// workspace host's poll, handed over the bridge; a page with no host polls for itself), never from a poll per tab.
// The page has a plain answer for each state it can be in: the feature off, no engine here (the server's reason,
// with "Open in your browser"), loading, a tab closed (closed while shown here: "Open again"; opened on an id the
// server does not know, such as a reopen from "recently closed": a new tab on the same address and profile, made at
// once from what this browser remembered), its profile deleted, a stored tab whose view is gone (after a restart:
// reopened at its last URL), a profile still unlocking, a load that failed, and lost contact with the app.
//
// Using the chrome while an agent drives (the address bar, back, forward, reload, stop) takes the tab over first:
// direct input makes the user the driver. Clicks and keys inside the native view itself never reach this page.
//
// /browser/new makes a tab: the only profile, or the one asked for (`?profile=`), else a pick among several; with
// none, a profile called "Personal" first. Then the page replaces its own address with the tab's.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, Bot, ExternalLink, RotateCw, UserRound, X } from "lucide-react";
import { Button, buttonVariants } from "@platform/shadcn/ui/button";
import { Input } from "@platform/shadcn/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@platform/shadcn/ui/popover";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@platform/shadcn/ui/empty";
import { useDocumentTitle } from "@platform/lib/hooks";
import { navigateUrl } from "@platform/lib/router";
import { addressTarget, showUrl } from "@platform/lib/url-bar";
import { browserNativeHere, reportBrowserPlace } from "@platform/lib/workspace-bridge";
import { browserTabsAvailable, useBrowserTabsFeature } from "@platform/lib/browser-tabs-flag";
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
import { agentName, browserTabLabel, driverView, loadErrorLine, newTabPlan, PROFILE_GONE_REASON, reopenPlan, tabsOpenLine } from "./browser-lib";
import { browserRouteOf, browserTabUrl } from "./routes";
import { useBrowserTabsList } from "./tabs-feed";

/** Where the Profiles settings row lives (shell/settings registry `browser-profiles`: Preferences › Experimental
 *  flags, under Browser tabs). */
export const PROFILES_SETTINGS_URL = "/preferences?tab=features&s=browser-profiles";
/** …and the Browser tabs switch (registry `browser-tabs`). */
const FLAG_SETTINGS_URL = "/preferences?tab=features&s=browser-tabs";

/** Said when the server gave no reason of its own. */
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
function remember(t: Pick<BrowserTab, "id" | "profile" | "url" | "title">) {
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
function forget(id: string) {
  try {
    const all = readSeen();
    if (!(id in all)) return;
    delete all[id];
    localStorage.setItem(MEMO_KEY, JSON.stringify(all));
  } catch {
    /* ditto */
  }
}

function openOutside(url: string) {
  window.open(url, "_blank", "noopener");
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
    // `border-0`: Empty carries shadcn's `border-dashed`, and with Tailwind's preflight off (styles/tailwind.css) the
    // UA's medium border width shows it as a white dashed frame round the whole box.
    <Empty className="h-full border-0">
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
      {/* A plain <button>, not the shadcn Button: that one is a function component without forwardRef (React 18),
          so the trigger's ref never reached the element, the popover had no anchor and stayed unpositioned at
          opacity 0 — open, focused and invisible. */}
      <PopoverTrigger
        render={
          <button
            type="button"
            className={buttonVariants({ variant: "ghost", size: "sm", className: "max-w-40 text-muted-foreground" })}
            title={`Profile: ${name}`}
          />
        }
      >
        <UserRound aria-hidden="true" />
        <span className="truncate">{name}</span>
      </PopoverTrigger>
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
  /** The tab can take the reader's input now (live, the engine usable). While an agent drives, input takes the tab
   *  over first (the page's `act` / `go`). */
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
  const canAct = usable;
  const driverName = driver?.agent ? agentName(driver.agent, experts) : null;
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
        placeholder="Search or enter an address"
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
            {driver.kind === "agent" ? `${driverName ?? "An agent"} is driving` : "You're driving"}
          </span>
          <Button
            variant="outline"
            size="sm"
            className="max-w-48"
            title={driver.kind === "user" && driverName ? `Hand back to ${driverName}` : undefined}
            onClick={() => onAction(driver.kind === "agent" ? "take-over" : "hand-back")}
          >
            <span className="truncate">
              {driver.kind === "agent" ? "Take over" : driverName ? `Hand back to ${driverName}` : "Hand back"}
            </span>
          </Button>
        </span>
      )}
      {/* No tab (closed, an unknown id, loading): no chip, or it would read "Profile: Profile". */}
      {tab && <ProfileChip profile={profile} experts={experts} onOpenChange={onChipOpenChange} />}
    </div>
  );
}

// ---- one tab ------------------------------------------------------------------------------------------------------

function BrowserTabView({ id }: { id: string }) {
  const list = useBrowserTabsList();
  // The tab as read by itself, while the list does not (yet) hold it: a tab made a moment ago, before the list's
  // next answer.
  const [direct, setDirect] = useState<BrowserTab | null>(null);
  const [gone, setGone] = useState(false);
  const [profiles, setProfiles] = useState<BrowserProfile[] | null>(null);
  const [profilesEngine, setProfilesEngine] = useState<BrowserEngine | null>(null);
  const [chipOpen, setChipOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [reopenError, setReopenError] = useState<string | null>(null);
  const [native] = useState(browserNativeHere);
  const experts = useExperts();
  const box = useRef<HTMLDivElement | null>(null);
  // Was the tab alive while this page showed it? Then a close is one the reader (or an agent) made, and the page
  // only offers "Open again"; never set, the page was opened on an id the server does not know.
  const watched = useRef(false);

  const listed = list.tabs.find((t) => t.id === id) ?? null;
  const tab = gone ? null : (listed ?? direct);
  if (tab) watched.current = true;

  // In the list: the list is the record from now on.
  useEffect(() => {
    if (listed) setDirect(null);
  }, [listed]);

  // Not in a list that answered: a tab it held before was closed; one it never held is asked for by itself once per
  // list revision (made a moment ago, or a 404: no such tab).
  const asked = useRef<number | null>(null);
  useEffect(() => {
    if (list.state !== "ok" || listed || gone) return;
    if (watched.current && !direct) {
      setGone(true);
      return;
    }
    if (asked.current === list.rev) return;
    asked.current = list.rev;
    const ac = new AbortController();
    getTab(id, { signal: ac.signal })
      .then((t) => setDirect(t))
      .catch((e: unknown) => {
        if (!ac.signal.aborted && statusOf(e) === 404) {
          setDirect(null);
          setGone(true);
        }
      });
    return () => ac.abort();
  }, [list.state, list.rev, listed, gone, direct, id]);

  // What this browser remembers of the tab, for a reopen after it is gone.
  useEffect(() => {
    if (tab) remember(tab);
  }, [tab?.id, tab?.url, tab?.title, tab?.profile]); // eslint-disable-line react-hooks/exhaustive-deps

  // The chip is not drawn without a tab: an open one unmounted that way must not keep the view withdrawn.
  const hasTab = !!tab;
  useEffect(() => {
    if (!hasTab) setChipOpen(false);
  }, [hasTab]);

  // An error from the chrome lasts until the page moves on.
  useEffect(() => setActionError(null), [tab?.url]);

  // The profiles (the chip, a profile still unlocking or deleted) and whether the engine can run here.
  const profileId = tab?.profile ?? null;
  // Which tab profile the last read was asked for: a list read before the tab was known (a profile made a moment
  // ago) must not read as "its profile was deleted".
  const askedFor = useRef<string | null>(null);
  askedFor.current = profileId;
  const [profilesFor, setProfilesFor] = useState<string | null>(null);
  const loadProfiles = useCallback(() => {
    const forProfile = askedFor.current;
    listProfiles()
      .then((r) => {
        setProfiles(r.profiles);
        setProfilesEngine(r.engine);
        setProfilesFor(forProfile);
      })
      .catch(() => {
        /* the list feed says when the app is unreachable */
      });
  }, []);
  useEffect(loadProfiles, [loadProfiles, profileId, gone]);
  const engine = list.engine ?? profilesEngine;
  const profile = profiles?.find((p) => p.id === profileId) ?? null;
  const profileGone = !!tab && profiles !== null && profilesFor === tab.profile && !profile;
  const unlocking = !!profile?.sealed && !!tab?.live;
  // While its profile unlocks, look again every two seconds.
  useEffect(() => {
    if (!unlocking) return;
    const t = window.setInterval(loadProfiles, 2000);
    return () => window.clearInterval(t);
  }, [unlocking, loadProfiles]);

  const usableHere = !!engine?.usable && native;

  // A 404 from any call: the tab is gone.
  const failed = (e: unknown, fallback: string) => {
    if (statusOf(e) === 404) {
      setGone(true);
      return;
    }
    setActionError((e as Error).message || fallback);
  };

  // A stored tab whose view is gone (a restart): opened again at its last URL, once.
  const reopened = useRef(false);
  const [reopenFailed, setReopenFailed] = useState<string | null>(null);
  useEffect(() => {
    if (!tab || tab.live || !usableHere || profileGone || reopened.current) return;
    reopened.current = true;
    navigateTab(id, tab.url || "about:blank").catch((e: unknown) => {
      if (statusOf(e) === 404) setGone(true);
      else setReopenFailed((e as Error).message || "Could not open this tab again.");
    });
  }, [tab, usableHere, profileGone, id]);

  // DIRECT INPUT MAKES THE READER THE DRIVER: while an agent drives, the chrome takes the tab over first.
  const takeOverFirst = async () => {
    if (tab?.driver === "agent") await tabAction(id, "take-over");
  };
  const act = (a: TabAction) => {
    setActionError(null);
    const first = a === "take-over" || a === "hand-back" ? Promise.resolve() : takeOverFirst();
    first.then(() => tabAction(id, a)).catch((e: unknown) => failed(e, "That did not work."));
  };
  const go = (url: string) => {
    setActionError(null);
    takeOverFirst()
      .then(() => navigateTab(id, url))
      .catch((e: unknown) => failed(e, "Could not open that address."));
  };

  // A TAB THE SERVER DOES NOT KNOW (browser-lib `reopenPlan`): made again on its address and profile, once, when this
  // page never saw it alive; else the closed state.
  const seen = gone ? readSeen()[id] : undefined;
  const plan = gone ? reopenPlan({ seen, watched: watched.current, profiles, canShow: usableHere, tried: reopenError !== null }) : null;
  const recreating = useRef(false);
  useEffect(() => {
    if (plan?.kind !== "recreate" || recreating.current) return;
    recreating.current = true;
    createTab(plan.profile, plan.url || undefined)
      .then((t) => {
        remember(t);
        forget(id);
        void navigateUrl(browserTabUrl(t.id), { replace: true });
      })
      .catch((e: unknown) => setReopenError((e as Error).message || "Could not open it again."));
  }, [plan?.kind]); // eslint-disable-line react-hooks/exhaustive-deps
  const openAgain = (s: Seen) => {
    setReopenError(null);
    createTab(s.profile, s.url || undefined)
      .then((t) => {
        remember(t);
        forget(id);
        void navigateUrl(browserTabUrl(t.id), { replace: true });
      })
      .catch((e: unknown) => setReopenError((e as Error).message || "Could not open it again."));
  };

  useDocumentTitle(browserTabLabel(tab ?? (seen ? { title: seen.title, url: seen.url } : null)));

  const closed = gone || profileGone;
  const showsPage = !!tab && tab.live && usableHere && !unlocking && !closed && !reopenFailed;
  useNativePlace(id, showsPage && !chipOpen, box);

  let body: ReactNode = null;
  if (gone && (plan?.kind === "recreate" || plan?.kind === "wait")) {
    body = <Notice title="Opening…">{seen && <UrlLine url={seen.url} />}</Notice>;
  } else if (closed) {
    const reason = profileGone ? PROFILE_GONE_REASON : plan?.kind === "closed" ? plan.reason : null;
    const url = tab?.url ?? seen?.url ?? "";
    body = (
      <Notice
        title="This browser tab is closed"
        actions={
          <>
            {plan?.kind === "closed" && plan.openAgain && seen && (
              <Button variant="outline" size="sm" onClick={() => openAgain(seen)}>
                Open again
              </Button>
            )}
            <OpenOutsideButton url={url} />
          </>
        }
      >
        {reason ? <span className="block">{reason}</span> : !seen && !tab ? "It was closed here or in another window." : null}
        {reopenError && <span className="block">{reopenError}</span>}
        {url && <UrlLine url={url} />}
      </Notice>
    );
  } else if (engine && !engine.usable) {
    // The server's reason is one sentence: said once, as the title.
    body = (
      <Notice title={engine.reason || NO_ENGINE_TITLE} actions={tab && <OpenOutsideButton url={tab.url} />}>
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
  } else if (reopenFailed) {
    body = (
      <Notice
        title="Could not open this tab again"
        actions={
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setReopenFailed(null);
              reopened.current = false;
            }}
          >
            Try again
          </Button>
        }
      >
        <span className="block">{reopenFailed}</span>
        <UrlLine url={tab.url} />
      </Notice>
    );
  } else if (!tab.live) {
    body = <Notice title="Opening…">{<UrlLine url={tab.url} />}</Notice>;
  } else if (unlocking) {
    body = <Notice title={`Unlocking ${profile?.name || "the profile"}…`}>Its sign-ins are encrypted until a tab opens.</Notice>;
  }

  const band =
    (!closed && (actionError || loadErrorLine(tab))) || (list.state === "lost" ? "Lost contact with the app. Trying again…" : null);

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
    body = <Notice title={engine.reason || NO_ENGINE_TITLE} />;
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
                {p.open_count > 0 && <span className="text-xs text-muted-foreground">{tabsOpenLine(p.open_count)}</span>}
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
        {browserTabsAvailable() === false ? (
          // The switch is drawn only where a tab can be shown: pointing at it here would send the reader nowhere.
          <Notice title="Browser tabs are off">{NO_ENGINE_TITLE}.</Notice>
        ) : (
          <Notice
            title="Browser tabs are off"
            actions={
              <Button variant="outline" size="sm" onClick={() => void navigateUrl(FLAG_SETTINGS_URL)}>
                Open Experimental flags
              </Button>
            }
          >
            Turn them on in Preferences › Experimental flags › Browser tabs.
          </Notice>
        )}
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
