// CHATS ON WEB TABS, THEIR LABELS (D1742, D1816, SPEC BT-16). A chat started
// on an in-app browser tab lives in its site's folder (`<profile>/<site>`), or
// in the profile's folder on a tab with no site. Every surface that names a
// place names such a chat by its profile — a small dot in the profile's colour
// and its name — and its site, never "Fused".
//
// Pure where it can be; the one hook here reads the profiles store
// (browser-profiles) only for a folder that can be a profile, so a page that
// never shows one never asks the server for the list.
import { useSyncExternalStore } from "react";
import type { TaskWeb } from "./api";
import type { NewTaskHere } from "./chat-focus";
import { canonFsPath } from "./path-url";
import { urlForFsPath } from "./router";
import { browserFeatureOn } from "./browser-flag";
import { topWorkspaceHost, workspaceHost } from "./workspace-bridge";
import { browserProfileUi, profileList, profilesState, subscribeProfiles, type BrowserProfile, type ProfilesState } from "./browser-profiles";

/** The extension of a site file of before D1816; labels never show it. */
export const SITE_EXT = ".fusedsite";

function trimSlash(p: string): string {
  return p.replace(/\/+$/, "");
}

function lastSegment(p: string): string {
  const t = trimSlash(p);
  return t.slice(t.lastIndexOf("/") + 1);
}

/** A site file's name: something (not a folder break) before the extension. */
const SITE_RE = /[^/]\.fusedsite$/i;

/** Is `name` (or a path) an old site file's — something before `.fusedsite`,
 *  any capitals? The ONE test (the explorer's `browser-entries` re-exports it).
 *  With the Browser switch off there are none: a plain file (D1803). */
export function isSiteName(name: string): boolean {
  return browserFeatureOn() && SITE_RE.test(name);
}

/** Is `path` an old site file (by its extension)? */
export function isSiteFile(path: string | null | undefined): boolean {
  return !!path && isSiteName(path);
}

/** A name as labels show it: an old site file's without its extension
 *  (`en.wikipedia.org.fusedsite` → `en.wikipedia.org`); anything else as is. */
export function siteLabel(name: string): string {
  return isSiteName(name) ? name.slice(0, -SITE_EXT.length) : name;
}

/** What makes a link to a site's folder open the SITE (D1816; the server's
 *  `browser_profiles.SITE_DOOR`); without it the folder opens as any folder. */
export const SITE_OPEN_SEARCH = "?_site=1";

/** The link that opens the SITE at `path` (its folder, or an old site file). */
export function siteDoor(path: string): string {
  return urlForFsPath(path, isSiteName(path) ? "" : SITE_OPEN_SEARCH);
}

/** The folder `path` is in ("" at the root). */
export function parentDir(path: string): string {
  const t = trimSlash(path);
  return t.slice(0, Math.max(t.lastIndexOf("/"), 0));
}

/** Can `dir` be a browser profile folder at all: a direct child of a
 *  `browser/` folder (contract §1)? A cheap gate before the store is read. */
export function maybeProfileDir(dir: string | null | undefined): boolean {
  if (!dir) return false;
  const parts = trimSlash(dir).split("/");
  return parts.length >= 3 && parts[parts.length - 2] === "browser" && !!parts[parts.length - 1];
}

/** …a site's folder: directly in one of those (D1816). Only the server knows
 *  whether it is one (`FsEntry.site`, `StatResult.site`). */
export function maybeSiteDir(dir: string | null | undefined): boolean {
  return browserFeatureOn() && !!dir && maybeProfileDir(parentDir(dir));
}

/** The profile whose folder is `dir`, as the store lists it, else null (the
 *  store not loaded, profiles off, a plain folder of the same name). */
export function profileOfDir(dir: string | null | undefined, s: ProfilesState = profilesState()): BrowserProfile | null {
  if (!maybeProfileDir(dir)) return null;
  const want = trimSlash(dir!);
  return profileList(s).find((p) => trimSlash(p.path) === want) ?? null;
}

/** Are browser tabs live in this window (the host has them and native did
 *  not say it cannot keep profiles apart)? Off: a plain browser, a WebKit
 *  window, the switch off. */
export function browserTabsLive(): boolean {
  try {
    const b = (workspaceHost() ?? topWorkspaceHost())?.browser;
    return !!b && b.profilesNative?.() !== false;
  } catch {
    return false;
  }
}

/** The link a PROFILE's name opens (D1819): its start page in a browser tab, as
 *  the profile menu's New browser tab. Null where `dir` is no profile's folder
 *  or no browser tab opens here: the caller's folder link stands. */
export function profileDoor(dir: string): string | null {
  const p = profileOfDir(dir);
  return p && workspaceHost() && browserTabsLive() ? (browserProfileUi()?.startUrl(p.id) ?? null) : null;
}

/** The site folder `dir` is, as labels say it: its profile and its name
 *  (D1816). Null for any folder not directly in a listed profile's. */
export function sitePlaceOf(dir: string | null | undefined, s: ProfilesState = profilesState()): { profile: BrowserProfile; site: string } | null {
  const profile = dir ? profileOfDir(parentDir(dir), s) : null;
  return profile ? { profile, site: lastSegment(dir!) } : null;
}

/** What a label draws for a profile: its name and its colour. */
export interface ProfileFace {
  name: string;
  colour: string | null;
}

/** THE PROFILE A PLACE NAMES: the task's own `web` facts when it is a web
 *  chat (they carry the name and colour, and outlive the store), else the
 *  store's profile whose folder, or whose site's folder, `dir` is. Null: a
 *  plain folder. */
export function profileFace(dir: string | null | undefined, web?: TaskWeb | null, s?: ProfilesState): ProfileFace | null {
  if (web && web.profile) {
    return { name: web.profile_name || lastSegment(dir || "") || "Profile", colour: web.profile_colour };
  }
  const p = profileOfDir(dir, s) ?? sitePlaceOf(dir, s)?.profile;
  return p ? { name: p.name, colour: p.colour } : null;
}

/** THE WEB PLACE A PATH IS IN: the profile, and the site when it is a site's
 *  folder, anything inside one, or an old site file (D1816). Null: no web
 *  place, or the profiles are not read yet (`useWebPlace` asks for them). */
export function webPlaceOf(path: string | null | undefined, s: ProfilesState = profilesState()): { profile: string; site: string | null } | null {
  if (!path) return null;
  const at = trimSlash(path);
  for (const p of profileList(s)) {
    const dir = trimSlash(p.path);
    if (at === dir) return { profile: p.name, site: null };
    if (at.startsWith(dir + "/")) return { profile: p.name, site: siteLabel(at.slice(dir.length + 1).split("/")[0]!) };
  }
  const dir = parentDir(at);
  return isSiteFile(at) && maybeProfileDir(dir) ? { profile: lastSegment(dir), site: siteLabel(lastSegment(at)) } : null;
}

/** …in words: "Personal", or "Personal / reddit.com". Never a path. */
export function webPlaceWords(path: string | null | undefined, s?: ProfilesState): string | null {
  const at = webPlaceOf(path, s);
  return at && (at.site ? `${at.profile} / ${at.site}` : at.profile);
}

const NO_SUB = () => () => {};
const NONE = (): ProfilesState | null => null;

/** React: `profileFace` kept current. Subscribes to the profiles store only
 *  for a folder that can be a profile or a site and has no `web` facts of its own. */
export function useProfileFace(dir: string | null | undefined, web?: TaskWeb | null): ProfileFace | null {
  const asks = !(web && web.profile) && (maybeProfileDir(dir) || maybeSiteDir(dir));
  const s = useSyncExternalStore(asks ? subscribeProfiles : NO_SUB, asks ? profilesState : NONE, asks ? profilesState : NONE);
  return profileFace(dir, web, s ?? undefined);
}

/** React: `webPlaceOf` kept current. Reads the profiles only for a path that
 *  can be in one. */
export function useWebPlace(path: string | null | undefined): ReturnType<typeof webPlaceOf> {
  const asks = browserFeatureOn() && !!path && /\/browser\/[^/]/.test(path);
  const s = useSyncExternalStore(asks ? subscribeProfiles : NO_SUB, asks ? profilesState : NONE, asks ? profilesState : NONE);
  return s ? webPlaceOf(path, s) : null;
}

/** …and `webPlaceWords`. */
export function useWebPlaceWords(path: string | null | undefined): string | null {
  const at = useWebPlace(path);
  return at && (at.site ? `${at.profile} / ${at.site}` : at.profile);
}

/** What the panel chat is told about the web tab it starts on (contract §5;
 *  the first message's app-state note). */
export interface WebTabStart {
  /** The chat's folder: the site's, or the profile's (D1816). */
  folder: string;
  profile: string | null;
  /** The profile's name. */
  name: string;
  /** The site the tab is on; null on a blank, search or sign-in page. */
  site: string | null;
  /** The web address the tab is on now (its suggestion pills ask by it, D1780). */
  url?: string | null;
  /** The tab is still its start page (D1740): a new chat's pills, not the site's. */
  start?: boolean;
  /** The chat started: the tab is attached to it (server + tab address). */
  attach: (sessionId: string) => void;
}

/** THE WEB TAB A NEW CHAT ON `file` STARTS ON (D1742, BT-16): the active
 *  tab's, when it is a web tab and `file` is its folder — the chat's
 *  home followed the tab there. A chat on any other folder is no web chat,
 *  whatever tab is open. */
export function webStartFor(here: Pick<NewTaskHere, "webTab"> | null | undefined, file: string): WebTabStart | null {
  let web: WebTabStart | null = null;
  try {
    web = here?.webTab?.() ?? null;
  } catch {
    web = null;
  }
  if (!web || !file) return null;
  const norm = (p: string) => canonFsPath(trimSlash(p));
  return norm(web.folder) === norm(file) ? web : null;
}
