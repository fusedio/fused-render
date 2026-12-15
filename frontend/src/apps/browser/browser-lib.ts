// A browser tab's page, the pure half (BrowserTabPage is the React half): its strip label, who drives it, which
// profile a new tab takes, and how long the state poll waits after a failure. DOM-free so bun can test it.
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

/** What the driver indicator says: an agent drives (offer Take over); the user took the tab over from an agent (offer
 *  Hand back); or nothing to say. */
export type DriverView = { kind: "agent"; agent: BrowserAgent } | { kind: "user"; agent: BrowserAgent } | null;

export function driverView(tab: Pick<BrowserTab, "driver" | "agent"> | null | undefined): DriverView {
  if (!tab?.agent) return null;
  if (tab.driver === "agent") return { kind: "agent", agent: tab.agent };
  if (tab.driver === "user") return { kind: "user", agent: tab.agent };
  return null;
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

/** The grants a profile's settings row edits: experts by slug, and one "Any task" switch for `{kind:"task",id:"*"}`.
 *  Other task grants (one task by session, set by the server) are kept as they are. */
export function grantsWith(grants: readonly BrowserAgent[], change: { expert: string; on: boolean } | { anyTask: boolean }): BrowserAgent[] {
  const has = (a: BrowserAgent) => grants.some((g) => g.kind === a.kind && g.id === a.id);
  const without = (a: BrowserAgent) => grants.filter((g) => !(g.kind === a.kind && g.id === a.id));
  const agent: BrowserAgent = "expert" in change ? { kind: "expert", id: change.expert } : { kind: "task", id: "*" };
  const on = "expert" in change ? change.on : change.anyTask;
  if (on) return has(agent) ? [...grants] : [...grants, agent];
  return without(agent);
}

export const anyTaskGranted = (grants: readonly BrowserAgent[]): boolean => grants.some((g) => g.kind === "task" && g.id === "*");
export const expertGranted = (grants: readonly BrowserAgent[], slug: string): boolean =>
  grants.some((g) => g.kind === "expert" && (g.id === slug || g.id === "*"));
