// BROWSER PROFILES, THE CLIENT STORE (D1741, SPEC BT-15): the profiles the
// in-app browser tabs can be in, as `GET /api/browser/profiles` lists them.
// One copy per document (each tab frame is its own realm): read on first use,
// again after every change made here, when the window takes the focus, and
// when another document of this origin says it changed one (a broadcast).
//
// IT DEGRADES QUIETLY: a server without the route (404), an engine that
// cannot keep profiles apart (`supported: false`) or a failed read leaves
// `profilesOn()` false — no circle, no menu rows, and tabs behave as before.
import { useSyncExternalStore } from "react";
import { browserFeatureOn } from "@platform/lib/browser-flag";
import { deepLinkScheme } from "@platform/lib/flavor";
import {
  copyBrowserSignins,
  createBrowserProfile,
  deleteBrowserProfile,
  getBrowserProfiles,
  setDefaultBrowserProfile,
  updateBrowserProfile,
  type BrowserProfile,
  type BrowserProfiles,
  type HttpError,
  type SigninSource,
} from "./api";

export type { BrowserProfile, BrowserProfiles, SigninSource } from "./api";

export interface ProfilesState {
  /** "idle": never read · "loading": the first read is out · "ready": read ·
   *  "off": this server has no profiles (or the first read failed). */
  status: "idle" | "loading" | "ready" | "off";
  data: BrowserProfiles | null;
}

const CHANNEL = "fused:browser-profiles";

let state: ProfilesState = { status: "idle", data: null };
let inFlight: Promise<void> | null = null;
let wired = false;
let channel: BroadcastChannel | null = null;
const listeners = new Set<() => void>();
const firstWaiters = new Set<() => void>();

function set(next: Partial<ProfilesState>): void {
  state = { ...state, ...next };
  for (const l of Array.from(listeners)) l();
  if (state.status === "ready" || state.status === "off") {
    const waiting = Array.from(firstWaiters);
    firstWaiters.clear();
    for (const fn of waiting) fn();
  }
}

/** Not this server's (no route, an old build): every later read is skipped. */
function isMissingRoute(err: unknown): boolean {
  const status = (err as HttpError | null)?.status;
  return status === 404 || status === 405 || err instanceof SyntaxError;
}

function wire(): void {
  // A stand-in window (unit tests render rows with one) has no listeners to add.
  if (wired || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  wired = true;
  window.addEventListener("focus", () => void refreshProfiles());
  try {
    channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(CHANNEL) : null;
    if (channel) channel.onmessage = () => void readAgain();
  } catch {
    channel = null;
  }
}

/** Read the list (now, or join the read already out). */
export function refreshProfiles(): Promise<void> {
  // The Browser switch off: there are none, and the server is not asked (D1803).
  if (!browserFeatureOn()) {
    if (state.status !== "off") set({ status: "off", data: null });
    return Promise.resolve();
  }
  wire();
  if (inFlight) return inFlight;
  if (state.status === "idle") set({ status: "loading" });
  inFlight = getBrowserProfiles()
    .then(
      (data) => {
        const ok = !!data && Array.isArray(data.profiles);
        set({ status: ok ? "ready" : "off", data: ok ? data : null });
      },
      (err) => {
        // A route that is not there stays "off"; a read that failed keeps
        // what was known (the next focus asks again).
        if (isMissingRoute(err) || !state.data) set({ status: "off", data: null });
      },
    )
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/** Read after a change, here or in another document: a read already out may
 *  have left before it, so that one's answer does not do. */
async function readAgain(): Promise<void> {
  if (inFlight) await inFlight;
  await refreshProfiles();
}

/** The store as it is now (read first on the first call). */
export function profilesState(): ProfilesState {
  if (state.status === "idle") void refreshProfiles();
  return state;
}

export function subscribeProfiles(fn: () => void): () => void {
  listeners.add(fn);
  if (state.status === "idle") void refreshProfiles();
  return () => listeners.delete(fn);
}

/** React: the store, kept current. */
export function useBrowserProfiles(): ProfilesState {
  return useSyncExternalStore(subscribeProfiles, profilesState, profilesState);
}

const OFF_SUBSCRIBE = () => () => {};
const OFF_SNAPSHOT = (): ProfilesState | null => null;

/** React: the store while `on` (the Browser tabs switch), else null — and
 *  then nothing is read, so a surface that is there with the switch off
 *  (Settings, the + menu) never asks the server about profiles. */
export function useBrowserProfilesWhile(on: boolean): ProfilesState | null {
  return useSyncExternalStore<ProfilesState | null>(
    on ? subscribeProfiles : OFF_SUBSCRIBE,
    on ? profilesState : OFF_SNAPSHOT,
    on ? profilesState : OFF_SNAPSHOT,
  );
}

/** Resolve once the first read has an answer (or after `timeoutMs`). */
export function whenProfilesKnown(timeoutMs = 3000): Promise<void> {
  if (state.status === "ready" || state.status === "off") return Promise.resolve();
  void refreshProfiles();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      firstWaiters.delete(done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    firstWaiters.add(done);
  });
}

/** The profiles whose folder is there (the server also lists the ones
 *  gone from disk, kept a while for its own bookkeeping: never offered). */
function liveRows(s: ProfilesState): BrowserProfile[] {
  return (s.data?.profiles ?? []).filter((p) => !p.missing);
}

/** Are profiles on here: the server says they are live in this run, and
 *  there is at least one? */
export function profilesOn(s: ProfilesState = state): boolean {
  return s.status === "ready" && !!s.data?.supported && liveRows(s).length > 0;
}

/** The switch is on but profiles wait for the app's next start. */
export function profilesNeedRestart(s: ProfilesState = state): boolean {
  return s.status === "ready" && !!s.data?.restart;
}

export function profileList(s: ProfilesState = state): BrowserProfile[] {
  return profilesOn(s) ? liveRows(s) : [];
}

/** Every profile the server lists, whether or not tabs can use them here
 *  (the explorer draws a profile folder's avatar with browser tabs off too,
 *  D1742). Missing folders included; the caller filters. */
export function knownProfiles(s: ProfilesState = state): BrowserProfile[] {
  return s.status === "ready" ? (s.data?.profiles ?? []) : [];
}

/** The FIRST profile, or null: what a tab, chat or history row naming none is
 *  in. Not the user's pick — for a new tab or the "Default" mark, use
 *  `preferredProfileId`. */
export function defaultProfileId(s: ProfilesState = state): string | null {
  if (!profilesOn(s)) return null;
  const list = liveRows(s);
  const named = s.data!.default;
  return named && list.some((p) => p.id === named) ? named : (list[0]?.id ?? null);
}

export function profileById(id: string | null | undefined, s: ProfilesState = state): BrowserProfile | null {
  if (!id) return null;
  return profileList(s).find((p) => p.id === id) ?? null;
}

/** The profile the user made the default (Manage profiles, D1830), which a new
 *  browser tab opens in; none picked, or it is gone, the first. */
export function preferredProfileId(s: ProfilesState = state): string | null {
  if (!profilesOn(s)) return null;
  const id = s.data!.preferred;
  return id && profileById(id, s) ? id : defaultProfileId(s);
}

/** A plain sentence from a failed call: the server's own, else a fallback. */
export function profileErrorText(err: unknown, fallback: string): string {
  const e = err as HttpError | null;
  const body = e?.body as { error?: unknown; detail?: unknown } | null | undefined;
  // The server answers `{"error": "<sentence>"}` (routers/browser_profiles).
  if (body && typeof body.error === "string" && body.error) return body.error;
  if (body && typeof body.detail === "string" && body.detail) return body.detail;
  if (e && typeof e.status === "number" && e.message && !/^HTTP \d+$/.test(e.message)) return e.message;
  return fallback;
}

/** After a change: this document reads again, and every other is told
 *  (also after a profile folder was renamed or removed from the explorer). */
export async function profilesChanged(): Promise<void> {
  return changed();
}

/** After a change: this document reads again, and every other is told. */
async function changed(): Promise<void> {
  await readAgain();
  try {
    channel?.postMessage("changed");
  } catch {
    /* no channel: their focus reads it */
  }
}

export async function addProfile(name: string, colour?: string): Promise<BrowserProfile> {
  const row = await createBrowserProfile({ name, ...(colour ? { colour } : {}) });
  await changed();
  return row;
}

export async function editProfile(id: string, body: { name?: string; colour?: string }): Promise<BrowserProfile> {
  const row = await updateBrowserProfile(id, body);
  await changed();
  return row;
}

/** Make `id` the default for new tabs (D1830); every document reads again. */
export async function makeDefaultProfile(id: string): Promise<void> {
  const { preferred } = await setDefaultBrowserProfile(id);
  await changed();
  // The server took it, but the read after it failed: its answer stands.
  if (state.data && state.data.preferred !== preferred) set({ data: { ...state.data, preferred } });
}

export async function removeProfile(id: string): Promise<void> {
  await deleteBrowserProfile(id);
  await changed();
}

/** Copy a Chrome profile's or a bot browser's sign-ins into profile `id`
 *  (D1744): the count and the signed-in sites; every document reads again. */
export async function copySignins(id: string, source: Pick<SigninSource, "kind" | "id">): Promise<{ copied: number; sites: string[] }> {
  const res = await copyBrowserSignins(id, { kind: source.kind, id: source.id });
  await changed();
  return res;
}

// THE PROFILE UI AN APP CAN ASK FOR (D1742): the explorer offers Add / Edit /
// Delete profile and "New browser tab" on profile folders, but the dialogs and
// the tab URL codec are the shell's (an app may not import shell). The shell
// hands them over here once per document (App.tsx); before that, or in a
// document without the shell, nothing is offered.
export type ProfileUiDialog =
  | { kind: "add" }
  | { kind: "edit"; id: string; onSaved?: (p: BrowserProfile) => void }
  | { kind: "delete"; id: string; onDeleted?: () => void };

export interface BrowserProfileUi {
  /** Open one of the profile dialogs over this document. */
  dialog(req: ProfileUiDialog): void;
  /** A `/browser` tab URL on `web` (null: blank) in `profile`. */
  pageUrl(web: string | null, profile: string | null): string;
  /** A NEW browser tab's URL in `profile`: the start page (D1740). */
  startUrl(profile: string | null): string;
}

let ui: BrowserProfileUi | null = null;

export function provideBrowserProfileUi(next: BrowserProfileUi): void {
  ui = next;
}

export function browserProfileUi(): BrowserProfileUi | null {
  return ui;
}

/** Test seam: the store as given (no read). */
export function setProfilesStateForTests(next: Partial<ProfilesState>): void {
  inFlight = null;
  state = { status: "idle", data: null, ...next };
}


// ---- restart to finish turning Browser tabs on (D1749) ----------------------

/** The same-version relaunch that brings profiles live: `app.begin_relaunch`
 *  through `<scheme>://relaunch?reason=browser` (deeplink.py), which a
 *  process with profiles already live ignores. */
export function browserRelaunchHref(): string {
  return `${deepLinkScheme()}://relaunch?reason=browser`;
}

/** Navigate the TOP window: the native windows hand a deep link to the app only
 *  from their main frame (window_policy.navigation_action); in a frame (the
 *  Preferences dialog, a tab's page) it loads as an error page. */
function goTop(href: string): void {
  try {
    (window.top ?? window).location.assign(href);
  } catch {
    window.location.assign(href);
  }
}

/** Ask the app to restart for profiles: the deep link, navigated (the OS
 *  hands it to the running app). `go` is the navigation, for a test. */
export function restartForProfiles(go: (href: string) => void = goTop): void {
  go(browserRelaunchHref());
}

/** Should switching Browser tabs on ask to restart? Only when it went from
 *  off to on and the server says profiles wait for the next start. Pure. */
export function shouldAskRestart(was: boolean, now: boolean, s: ProfilesState | null): boolean {
  return !was && now && !!s && profilesNeedRestart(s);
}

/** The dialog's line about chats still working: session hosts outlive the
 *  quit, so their turns go on (claude_agent/session_host.py). Pure. */
export function runningChatsLine(n: number): string {
  if (n <= 0) return "";
  return n === 1 ? " 1 chat is still working; it continues after the restart." : ` ${n} chats are still working; they continue after the restart.`;
}
