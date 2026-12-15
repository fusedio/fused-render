// A browser tab's page, the pure half (BrowserTabPage is the React half): its strip label, who drives it, which
// profile a new tab takes, how long the shared poll waits after a failure, which popups and agent-opened tabs this
// window claims (the workspace host's half), and what a page for a closed tab does. DOM-free so bun can test it.
import type { BrowserAgent, BrowserProfile, BrowserTab } from "./api";

/** The page's host ("example.com"), or "" for a blank or unreadable URL. */
export function hostOf(url: string | null | undefined): string {
  if (!url || url === "about:blank") return "";
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** The tab's name in the strip and the window title: the web page's title, else its host, else "Browser". */
export function browserTabLabel(tab: Pick<BrowserTab, "title" | "url"> | null | undefined): string {
  const title = (tab?.title || "").trim();
  if (title) return title;
  return hostOf(tab?.url) || "Browser";
}

/** An agent as a person reads it: an expert by its name (its slug while the list has not loaded), a task as "A task"
 *  (every task, for the "*" grant). */
export function agentName(agent: BrowserAgent, experts: readonly { id: string; name: string }[]): string {
  if (agent.kind === "expert") {
    if (agent.id === "*") return "Any expert";
    return experts.find((e) => e.id === agent.id)?.name || agent.id;
  }
  return agent.id === "*" ? "Any task" : "A task";
}

/** What the driver indicator says: an agent drives (offer Take over); the user holds the tab (offer Hand back — to the
 *  agent that drove it, when the server still names one); or nothing to say. `agent` is null when the server names
 *  none. */
export type DriverView = { kind: "agent"; agent: BrowserAgent | null } | { kind: "user"; agent: BrowserAgent | null } | null;

export function driverView(tab: Pick<BrowserTab, "driver" | "agent"> | null | undefined): DriverView {
  if (!tab) return null;
  if (tab.driver === "agent") return { kind: "agent", agent: tab.agent ?? null };
  if (tab.driver === "user") return { kind: "user", agent: tab.agent ?? null };
  return null;
}

/** A profile's open tabs, as its settings line says it. */
export function tabsOpenLine(n: number): string {
  return n <= 0 ? "No tabs open" : n === 1 ? "1 tab open" : `${n} tabs open`;
}

/** The band for a main-frame load that failed (`tab.error`, cleared by the server on the next good load): the page's
 *  host, never its whole URL. Null when there is nothing to say. */
export function loadErrorLine(tab: Pick<BrowserTab, "url" | "error"> | null | undefined): string | null {
  const error = (tab?.error || "").trim();
  if (!error) return null;
  const host = hostOf(tab?.url);
  return `${host || "This page"} did not load: ${error}`;
}

/** Which profile a new tab takes: the one the address names, the only one there is, none yet (make the first one),
 *  or the reader picks among several. */
export type NewTabPlan = { kind: "use"; profile: string } | { kind: "make-first" } | { kind: "pick" };

export function newTabPlan(profiles: readonly Pick<BrowserProfile, "id">[], asked: string | null): NewTabPlan {
  if (asked && profiles.some((p) => p.id === asked)) return { kind: "use", profile: asked };
  if (profiles.length === 0) return { kind: "make-first" };
  if (profiles.length === 1) return { kind: "use", profile: profiles[0].id };
  return { kind: "pick" };
}

/** How long the state poll waits before its next try after `failures` failures in a row: 1 s, 2 s, 4 s … up to 15 s. */
export function pollBackoffMs(failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(15000, 1000 * 2 ** (failures - 1));
}

/** The grants a profile's settings row edits: experts by slug, one "Any task" switch for `{kind:"task",id:"*"}`, and
 *  one "Every expert" switch for `{kind:"expert",id:"*"}` (set only through the API; while it stands, ticking single
 *  experts off would change nothing, so the row shows that switch instead). Other task grants (one task by session,
 *  set by the server) are kept as they are. */
export function grantsWith(
  grants: readonly BrowserAgent[],
  change: { expert: string; on: boolean } | { anyTask: boolean } | { anyExpert: boolean },
): BrowserAgent[] {
  const has = (a: BrowserAgent) => grants.some((g) => g.kind === a.kind && g.id === a.id);
  const without = (a: BrowserAgent) => grants.filter((g) => !(g.kind === a.kind && g.id === a.id));
  const agent: BrowserAgent =
    "expert" in change ? { kind: "expert", id: change.expert } : "anyExpert" in change ? { kind: "expert", id: "*" } : { kind: "task", id: "*" };
  const on = "expert" in change ? change.on : "anyExpert" in change ? change.anyExpert : change.anyTask;
  if (on) return has(agent) ? [...grants] : [...grants, agent];
  return without(agent);
}

export const anyTaskGranted = (grants: readonly BrowserAgent[]): boolean => grants.some((g) => g.kind === "task" && g.id === "*");
export const expertGranted = (grants: readonly BrowserAgent[], slug: string): boolean =>
  grants.some((g) => g.kind === "expert" && (g.id === slug || g.id === "*"));
export const everyExpertGranted = (grants: readonly BrowserAgent[]): boolean => grants.some((g) => g.kind === "expert" && g.id === "*");

// ---- which unsurfaced tabs this window claims (the workspace host) -------------------------------------------------

/** A popup whose source tab no window here hosts, and an agent-opened tab, wait this long for the FOCUSED window to
 *  claim them (a popup first gives the window that hosts its source the chance)… */
export const CLAIM_FOCUSED_MS = { popup: 1500, agent: 0 } as const;
/** …and this much longer before ANY window with the flag on does (a window nobody is in, or none focused). */
export const CLAIM_ANY_EXTRA_MS = 2500;

/** One tab this window should claim, and how to show it once claimed: next to its source tab and active (a popup the
 *  reader made here), or at the end of the strip in the background (an agent's tab, or a popup that lost its window). */
export interface ClaimPlan {
  id: string;
  after: string | null;
  active: boolean;
}

export interface ClaimContext {
  /** Browser tab ids this window's strip holds. */
  hosted: ReadonlySet<string>;
  /** Is this window focused? */
  focused: boolean;
  now: number;
  /** When this window first saw each tab unsurfaced (the caller records it). */
  seen: ReadonlyMap<string, number>;
  /** Ids this window claimed already or is claiming: never asked twice. */
  asked: ReadonlySet<string>;
}

/** Which of `tabs` this window claims now, and in how many ms the answer could change without a new list (null: not
 *  until the list or the focus changes). Only `surfaced === false` tabs count (a tab some window claimed, before or
 *  after a reload, is never opened again by this). */
export function claimPlans(
  tabs: readonly Pick<BrowserTab, "id" | "source" | "surfaced">[],
  ctx: ClaimContext,
): { claim: ClaimPlan[]; recheckIn: number | null } {
  const claim: ClaimPlan[] = [];
  let recheckIn: number | null = null;
  const later = (ms: number) => {
    if (ms > 0 && (recheckIn === null || ms < recheckIn)) recheckIn = ms;
  };
  for (const t of tabs) {
    if (t.surfaced !== false || ctx.asked.has(t.id) || ctx.hosted.has(t.id)) continue;
    const source = t.source || null;
    if (source && ctx.hosted.has(source)) {
      claim.push({ id: t.id, after: source, active: true });
      continue;
    }
    const waited = ctx.now - (ctx.seen.get(t.id) ?? ctx.now);
    const focusedAt = source ? CLAIM_FOCUSED_MS.popup : CLAIM_FOCUSED_MS.agent;
    const anyAt = focusedAt + CLAIM_ANY_EXTRA_MS;
    if ((ctx.focused && waited >= focusedAt) || waited >= anyAt) {
      // A popup is still the reader's own: shown at once in the window they are in. An agent's tab never takes focus.
      claim.push({ id: t.id, after: null, active: !!source && ctx.focused });
      continue;
    }
    if (ctx.focused) later(focusedAt - waited);
    later(anyAt - waited);
  }
  return { claim, recheckIn };
}

// ---- a page for a tab the server does not know -------------------------------------------------------------------

/** What `/browser/<id>` does when the server has no tab `id`:
 *   - `recreate`: the page was opened on an id it never saw alive (a reopen from "recently closed", a reload) and this
 *     browser remembers its address and profile: make a new tab there and move to its id, once;
 *   - `wait`: the profiles are not read yet;
 *   - `closed`: say it is closed, with `reason` (null: the plain line) and whether "Open again" is offered. */
export type ReopenPlan =
  | { kind: "recreate"; profile: string; url: string }
  | { kind: "wait" }
  | { kind: "closed"; reason: string | null; openAgain: boolean };

export const PROFILE_GONE_REASON = "The profile it used was deleted.";

export function reopenPlan(args: {
  seen: { profile: string; url: string } | null | undefined;
  /** The tab was alive while this page showed it (closed while watched: never made again on its own). */
  watched: boolean;
  profiles: readonly Pick<BrowserProfile, "id">[] | null;
  /** This window can show a tab now (engine usable, desktop app). */
  canShow: boolean;
  /** A recreate was tried already on this page. */
  tried: boolean;
}): ReopenPlan {
  const { seen } = args;
  if (!seen) return { kind: "closed", reason: null, openAgain: false };
  if (args.profiles === null) return { kind: "wait" };
  if (!args.profiles.some((p) => p.id === seen.profile)) return { kind: "closed", reason: PROFILE_GONE_REASON, openAgain: false };
  if (!args.canShow) return { kind: "closed", reason: null, openAgain: false };
  if (args.watched || args.tried) return { kind: "closed", reason: null, openAgain: true };
  return { kind: "recreate", profile: seen.profile, url: seen.url };
}
