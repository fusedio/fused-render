// BROWSER PROFILE FOLDERS AND THEIR SITES IN THE EXPLORER (D1742, D1816, SPEC
// BT-16), the pure half: which folder is a profile, what a site's name shows,
// where opening one goes. DOM-free, for its test.
//
// A PROFILE is a folder the profiles store lists (the server's rule: a direct
// child of `<fused_dir>/browser/` with a readable marker) whose folder is
// there. A SITE is a folder in one that the server marks (`FsEntry.site`,
// `StatResult.site`): it opens as the site, its files behind "Open folder"
// (`SITE_FOLDER_SEARCH`). A `.fusedsite` file is the site of before D1816 and
// opens the same way wherever it sits (outside `browser/`, in the default
// profile), its label the name without the extension.
import type { BrowserProfile, BrowserSiteFile, BrowserSiteVisit } from "@platform/lib/api";
import type { ProfilesState } from "@platform/lib/browser-profiles";
import { maybeProfileDir, profileOfDir, siteLabel } from "@platform/lib/web-chat";

/** The view of a site's folder that lists its files; without it the folder's
 *  address opens the site (D1816; a canvas folder's listing asks the same). */
export const SITE_FOLDER_SEARCH = "?_mode=_listing";

/** Does this address ask for a site folder's files? */
export function asksListing(search: string): boolean {
  return new URLSearchParams(search).get("_mode") === "_listing";
}

// What a site file's name is and shows: ONE copy, in web-chat.
export { isSiteName, SITE_EXT, siteLabel } from "@platform/lib/web-chat";

function trim(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

function parentOf(p: string): string {
  const t = trim(p);
  const cut = t.lastIndexOf("/");
  return cut <= 0 ? "/" : t.slice(0, cut);
}

/** `<fused_dir>/browser`, or null while the config is not known. */
export function browserDirOf(fusedDir: string | null | undefined): string | null {
  return fusedDir ? trim(fusedDir) + "/browser" : null;
}

/** Is `path` the profiles' own folder, `<fused_dir>/browser`? */
export function isBrowserDir(path: string, fusedDir: string | null | undefined): boolean {
  const dir = browserDirOf(fusedDir);
  return !!dir && trim(path) === dir;
}

/** Is `path` the browser folder or anywhere under it (the explorer reads the
 *  profiles only there, so no other listing asks the server about them)? */
export function isUnderBrowserDir(path: string, fusedDir: string | null | undefined): boolean {
  const dir = browserDirOf(fusedDir);
  if (!dir) return false;
  const p = trim(path);
  return p === dir || p.startsWith(dir + "/");
}

/** The profile whose folder `path` is: a direct child of the browser folder
 *  that the store lists and that is there. Null for anything else. */
export function profileOfFolder(
  path: string,
  fusedDir: string | null | undefined,
  profiles: readonly BrowserProfile[],
): BrowserProfile | null {
  const dir = browserDirOf(fusedDir);
  const p = trim(path);
  if (!dir || parentOf(p) !== dir) return null;
  return profiles.find((r) => !r.missing && trim(r.path) === p) ?? null;
}

/** Is `path` directly in a profile's folder (a site's folder, or one of the
 *  person's own)? */
export function inProfileFolder(
  path: string,
  fusedDir: string | null | undefined,
  profiles: readonly BrowserProfile[],
): boolean {
  return profileOfFolder(parentOf(path), fusedDir, profiles) !== null;
}

/** THE QUESTION BEFORE SITE FILES GO TO THE TRASH: what goes with them. Null
 *  when none of `rows` is a site (a plain delete, unasked). */
export function siteDeleteAsk(
  rows: readonly { path: string; name: string; isDir: boolean }[],
  profiles?: ProfilesState,
): { title: string; message: string } | null {
  const sites = rows.filter((r) => !r.isDir && isSiteName(r.name));
  if (!sites.length) return null;
  const dir = parentOf(sites[0].path);
  // Named only when it is the one profile they are all in.
  const profile = sites.every((r) => parentOf(r.path) === dir) && maybeProfileDir(dir) ? (profileOfDir(dir, profiles)?.name ?? dir.slice(dir.lastIndexOf("/") + 1)) : "";
  const where = profile ? ` in ${profile}` : "";
  if (rows.length === 1) {
    return { title: `Delete ${siteLabel(sites[0].name)}?`, message: `Its history${where} and its links to chats go to the Trash.` };
  }
  return {
    title: `Delete ${rows.length} ${sites.length === rows.length ? "sites" : "items"}?`,
    message: `The history${where} and the links to chats of ${sites.length === 1 ? siteLabel(sites[0].name) : `${sites.length} sites`} go to the Trash.`,
  };
}

function isHttp(url: string | null | undefined): url is string {
  return typeof url === "string" && /^https?:\/\//i.test(url);
}

/** Where opening a site goes: its last page, else the site's front page.
 *  Null when neither is a web address (a broken file names no site). */
export function siteOpenUrl(data: Pick<BrowserSiteFile, "site" | "last_url"> | null, fallbackSite?: string): string | null {
  if (data && isHttp(data.last_url)) return data.last_url;
  const site = data?.site || fallbackSite || "";
  // A key with a port reads `host_port` (contract §1); an IPv6 key or a
  // hashed one is no host to type, so it gets no front page.
  const m = /^([a-z0-9.-]+?)(?:_(\d+))?$/.exec(site);
  if (!m) return null;
  const [, host, port] = m;
  if (!host.includes(".") && host !== "localhost") return null;
  return port ? `http://${host}:${port}/` : `https://${host}/`;
}

/** The pages a card lists: newest first, at most `n`. */
export function recentPages(visits: readonly BrowserSiteVisit[] | null | undefined, n = 10): BrowserSiteVisit[] {
  return [...(visits ?? [])].sort((a, b) => (b.last || 0) - (a.last || 0)).slice(0, n);
}

/** The chats started on a site, newest first. */
export function siteChats(data: Pick<BrowserSiteFile, "chats"> | null): { id: string; started: number; lastUrl: string; title: string }[] {
  const chats = data?.chats ?? {};
  return Object.entries(chats)
    .map(([id, c]) => {
      const last = c.trail?.length ? c.trail[c.trail.length - 1] : null;
      return { id, started: c.started || 0, lastUrl: c.last_url || last?.url || c.origin_url || "", title: last?.title || "" };
    })
    .sort((a, b) => b.started - a.started);
}
