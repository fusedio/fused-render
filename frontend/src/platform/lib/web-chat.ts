// CHATS ON WEB TABS, THEIR LABELS (D1742, SPEC BT-16). A chat started on an
// in-app browser tab lives in that tab's PROFILE folder and points at one
// domain file (`<site key>.fusedsite`, its origin). Every surface that names a
// place names such a chat by its profile — a small dot in the profile's colour
// and its name — and its site key without the extension, never "Fused".
//
// Pure where it can be; the one hook here reads the profiles store
// (browser-profiles) only for a folder that can be a profile, so a page that
// never shows one never asks the server for the list.
import { useSyncExternalStore } from "react";
import type { TaskWeb } from "./api";
import type { NewTaskHere } from "./chat-focus";
import { canonFsPath } from "./path-url";
import { browserFeatureOn } from "./browser-flag";
import { profileList, profilesState, subscribeProfiles, type BrowserProfile, type ProfilesState } from "./browser-profiles";

/** A domain file's extension (contract §1); labels never show it. */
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

/** Is `name` (or a path) a domain file's — something before `.fusedsite`,
 *  any capitals? The ONE test (the explorer's `browser-entries` re-exports it).
 *  With the Browser switch off there are none: a plain file (D1803). */
export function isSiteName(name: string): boolean {
  return browserFeatureOn() && SITE_RE.test(name);
}

/** Is `path` a domain file (by its extension)? */
export function isSiteFile(path: string | null | undefined): boolean {
  return !!path && isSiteName(path);
}

/** A name as labels show it: a domain file's without its extension
 *  (`en.wikipedia.org.fusedsite` → `en.wikipedia.org`); anything else as is. */
export function siteLabel(name: string): string {
  return isSiteName(name) ? name.slice(0, -SITE_EXT.length) : name;
}

/** The site key a domain file's path names (its label), else null. */
export function siteOfPath(path: string | null | undefined): string | null {
  return path && isSiteFile(path) ? siteLabel(lastSegment(path)) : null;
}

/** Can `dir` be a browser profile folder at all: a direct child of a
 *  `browser/` folder (contract §1)? A cheap gate before the store is read. */
export function maybeProfileDir(dir: string | null | undefined): boolean {
  if (!dir) return false;
  const parts = trimSlash(dir).split("/");
  return parts.length >= 3 && parts[parts.length - 2] === "browser" && !!parts[parts.length - 1];
}

/** The profile whose folder is `dir`, as the store lists it, else null (the
 *  store not loaded, profiles off, a plain folder of the same name). */
export function profileOfDir(dir: string | null | undefined, s: ProfilesState = profilesState()): BrowserProfile | null {
  if (!maybeProfileDir(dir)) return null;
  const want = trimSlash(dir!);
  return profileList(s).find((p) => trimSlash(p.path) === want) ?? null;
}

/** What a label draws for a profile: its name and its colour. */
export interface ProfileFace {
  name: string;
  colour: string | null;
}

/** THE PROFILE A PLACE NAMES: the task's own `web` facts when it is a web
 *  chat (they carry the name and colour, and outlive the store), else the
 *  store's profile whose folder `dir` is. Null: a plain folder. */
export function profileFace(dir: string | null | undefined, web?: TaskWeb | null, s?: ProfilesState): ProfileFace | null {
  if (web && web.profile) {
    return { name: web.profile_name || lastSegment(dir || "") || "Profile", colour: web.profile_colour };
  }
  const p = profileOfDir(dir, s);
  return p ? { name: p.name, colour: p.colour } : null;
}

/** A web place's path in words: "Personal", or "Personal / reddit.com" for a
 *  site file in a profile. Null: no web place. */
export function webPlaceWords(path: string, s?: ProfilesState): string | null {
  const site = siteOfPath(path);
  const dir = site ? path.slice(0, path.lastIndexOf("/")) : path;
  const name = profileOfDir(dir, s)?.name ?? (site && maybeProfileDir(dir) ? lastSegment(dir) : null);
  return site && name ? `${name} / ${site}` : name;
}

const NO_SUB = () => () => {};
const NONE = (): ProfilesState | null => null;

/** React: `profileFace` kept current. Subscribes to the profiles store only
 *  for a folder that can be a profile and has no `web` facts of its own. */
export function useProfileFace(dir: string | null | undefined, web?: TaskWeb | null): ProfileFace | null {
  const asks = !(web && web.profile) && maybeProfileDir(dir);
  const s = useSyncExternalStore(asks ? subscribeProfiles : NO_SUB, asks ? profilesState : NONE, asks ? profilesState : NONE);
  return profileFace(dir, web, s ?? undefined);
}

/** What the panel chat is told about the web tab it starts on (contract §5;
 *  the first message's app-state note). */
export interface WebTabStart {
  /** The profile folder (the chat's folder). */
  folder: string;
  profile: string | null;
  /** The profile's name. */
  name: string;
  /** The site key the tab is on, null on a blank tab. */
  site: string | null;
  /** The web address the tab is on now (its suggestion pills ask by it, D1780). */
  url?: string | null;
  /** The tab is still its start page (D1740): a new chat's pills, not the site's. */
  start?: boolean;
  /** The chat started: the tab is attached to it (server + tab address). */
  attach: (sessionId: string) => void;
}

/** THE WEB TAB A NEW CHAT ON `file` STARTS ON (D1742, BT-16): the active
 *  tab's, when it is a web tab and `file` is its profile folder — the chat's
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
