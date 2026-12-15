// The browser tabs API (fused_render/browser_tabs routes_profiles.py, routes_tabs.py), typed. Everything under
// /api/browser-tabs answers 404 while the `browser_tabs_enabled` preference is off; a tab cannot be made (409, with
// the reason) where the engine is not usable — outside the macOS desktop app, or on a Mac with no engine.
import { httpError, sourceHeader, type HttpError } from "@platform/lib/api";

export interface BrowserEngine {
  usable: boolean;
  /** Why not, in words a person can act on ("" when usable). */
  reason: string;
}

/** Who may drive a profile's tabs: an expert by slug, a task by session id; id "*" is every agent of that kind. */
export interface BrowserAgent {
  kind: "expert" | "task";
  id: string;
}

export interface BrowserProfile {
  id: string;
  name: string;
  /** Sealed (encrypted) at rest once its last tab closes. */
  encrypt: boolean;
  created: number;
  grants: BrowserAgent[];
  /** Encrypted on disk right now: its first tab unseals it, which takes a moment. */
  sealed: boolean;
  /** Whether any of its tabs is open now (`open_count` says how many). */
  open: boolean;
  /** How many tabs it has open. */
  open_count: number;
  /** Sites it holds a sign-in for ("signed in to"). */
  sites?: string[];
}

export interface BrowserTab {
  id: string;
  profile: string;
  url: string;
  title: string;
  loading: boolean;
  can_back: boolean;
  can_forward: boolean;
  /** Who acts on the page now: the user took it over, an agent drives it, or nobody has claimed it. */
  driver: "user" | "agent" | "none";
  /** The agent that drives it, or drove it last: it stays set while the user holds the tab, and Hand back returns the
   *  tab to it. */
  agent: BrowserAgent | null;
  /** Who opened it: an agent (its `browser_open`), or null for the user (a popup is the user's too). */
  opener: BrowserAgent | null;
  /** The tab a popup came from (⌘-click, `target=_blank`, "Open Link in New Tab"), else null. */
  source?: string | null;
  /** False for a popup or an agent-opened tab until a window has claimed it (`claimTab`) and shows it in its strip. */
  surfaced?: boolean;
  created: number;
  /** Bumped on every change; the long poll waits for a newer one. */
  rev: number;
  /** False: a stored record whose view does not exist (after a restart); opening it again re-creates the view at its
   *  last URL. */
  live: boolean;
  /** Why the last main-frame load failed, in a few words; cleared by the next load that succeeds. */
  error?: string | null;
}

const BASE = "/api/browser-tabs";

/** One request. Mutations carry the X-Fused write guard; an empty body (a 204) is `null`. */
async function call<T>(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method,
    signal,
    headers: {
      ...sourceHeader(),
      ...(method !== "GET" ? { "X-Fused": "1" } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) throw httpError((data as { error?: unknown } | null) ?? null, res.status);
  return data as T;
}

/** The status of a failed call, or null when it never reached the server. */
export const statusOf = (e: unknown): number | null =>
  e && typeof e === "object" && typeof (e as HttpError).status === "number" ? (e as HttpError).status! : null;

export const listProfiles = () => call<{ profiles: BrowserProfile[]; engine: BrowserEngine }>("GET", `${BASE}/profiles`);
export const createProfile = (name: string, encrypt = false) =>
  call<BrowserProfile>("POST", `${BASE}/profiles`, { name, encrypt });
export const updateProfile = (pid: string, patch: { name?: string; encrypt?: boolean }) =>
  call<BrowserProfile>("PATCH", `${BASE}/profiles/${encodeURIComponent(pid)}`, patch);
export const deleteProfile = (pid: string) => call<unknown>("DELETE", `${BASE}/profiles/${encodeURIComponent(pid)}`);
export const setProfileGrants = (pid: string, grants: BrowserAgent[]) =>
  call<BrowserProfile>("PUT", `${BASE}/profiles/${encodeURIComponent(pid)}/grants`, { grants });

/** Every tab, the engine's state and the registry's revision (`rev`, bumped on any change to any tab). The shared
 *  feed (tabs-feed.ts) long-polls this with `?since=<rev>&wait=<s>`; nothing else should poll it. */
export interface TabsList {
  tabs: BrowserTab[];
  engine: BrowserEngine;
  rev: number;
}
export const TABS_URL = `${BASE}/tabs`;
export const listTabs = () => call<TabsList>("GET", TABS_URL);
export const createTab = (profile: string, url?: string) =>
  call<BrowserTab>("POST", `${BASE}/tabs`, url ? { profile, url } : { profile });

/** One tab as it stands now (404: the server has no such tab). Its changes come from the shared list feed, never from
 *  a poll of this. */
export function getTab(tid: string, opts: { signal?: AbortSignal } = {}) {
  return call<BrowserTab>("GET", `${BASE}/tabs/${encodeURIComponent(tid)}`, undefined, opts.signal);
}

/** A popup or an agent-opened tab is shown by ONE window: the first to claim it gets `{claimed: true, tab}`, every
 *  later caller `{claimed: false}`. */
export const claimTab = (tid: string) =>
  call<{ claimed: boolean; tab?: BrowserTab }>("POST", `${BASE}/tabs/${encodeURIComponent(tid)}/claim`, {});

/** Close the tab: its view goes and the server drops its record (the id is gone for good; reopening the strip tab
 *  from "recently closed" makes a new tab on the same address and profile, BrowserTabPage). */
export const closeBrowserTab = (tid: string) => call<unknown>("DELETE", `${BASE}/tabs/${encodeURIComponent(tid)}`);
export const navigateTab = (tid: string, url: string) =>
  call<BrowserTab>("POST", `${BASE}/tabs/${encodeURIComponent(tid)}/navigate`, { url });

export type TabAction = "back" | "forward" | "reload" | "stop" | "take-over" | "hand-back";
export const tabAction = (tid: string, action: TabAction) =>
  call<BrowserTab | null>("POST", `${BASE}/tabs/${encodeURIComponent(tid)}/${action}`, {});

/** The default profile's name, made for a person's first browser tab. */
export const FIRST_PROFILE_NAME = "Personal";
