// THE ROWS OF A SITE'S AND A PROFILE FOLDER'S MENU (D1742, D1816, SPEC BT-16),
// one copy for every surface that shows them — the listing's row, the folder's
// kebab / background / crumb bar, the file's kebab — arranged by bar-menus'
// entryMenu ("site" / "profile"). Like canvas-rows: the surface adds only what
// is its own (the Delete that trashes a row, Reveal in Finder).
//
// What opening does lives here too, so the card's buttons (SiteCard) and the
// menu rows act the same way.
import { getBrowserSiteFile, type BrowserProfile } from "@platform/lib/api";
import { browserProfileUi, defaultProfileId, noteProfileUsed, profilesChanged } from "@platform/lib/browser-profiles";
import { copyToClipboard } from "@platform/lib/clipboard";
import { maybeSiteDir, siteDoor } from "@platform/lib/web-chat";
import { basename } from "@platform/lib/format";
import { notify } from "@platform/lib/notifications";
import { chatUrl } from "@platform/lib/queue";
import { navigateUrl, urlForFsPath } from "@platform/lib/router";
import { openInNewTab, topWorkspaceHost, workspaceHost, type WorkspaceHostApi } from "@platform/lib/workspace-bridge";
import type { MenuEntry } from "@platform/ui/ContextMenu";
import { MenuIcons } from "@platform/ui/MenuIcons";
import { recordRecentOpen } from "@apps/explorer/lib/recents";
import { isSiteName, siteDeleteAsk, siteLabel, siteOpenUrl, type SiteHeld } from "@apps/explorer/lib/browser-entries";

/** The window's host: this document's, else the top's. */
function host(): WorkspaceHostApi | null {
  return workspaceHost() ?? topWorkspaceHost();
}

/** Are browser tabs live in this window (the host has them and native did
 *  not say it cannot keep profiles apart)? Off: a plain browser, a WebKit
 *  window, the switch off. */
export function browserTabsLive(): boolean {
  try {
    const b = host()?.browser;
    return !!b && b.profilesNative?.() !== false;
  } catch {
    return false;
  }
}

/** Open an http(s) page in the default browser. */
export function openInDefaultBrowser(url: string): void {
  const b = host()?.browser;
  if (b) b.external(url);
  else window.open(url, "_blank", "noopener");
}

/** `url` in a browser tab of `profileId` (null: a site file outside the
 *  browser folder, which opens in the default profile) — the tab already on
 *  it there, else a new one. */
export function openSiteInTab(url: string, profileId: string | null): void {
  const profile = profileId ?? defaultProfileId();
  noteProfileUsed(profile);
  host()?.browser?.open(url, { profile });
}

/** Where a site's open goes (its last page, else its front page), read
 *  now; null when it names no web site. */
export async function siteFileUrl(path: string): Promise<string | null> {
  try {
    return siteOpenUrl(await getBrowserSiteFile(path), siteLabel(basename(path)));
  } catch {
    return siteOpenUrl(null, siteLabel(basename(path)));
  }
}

/** The question before `rows` go to the Trash (`siteDeleteAsk`), once the
 *  server has said which folders are sites and what is in them; null at once
 *  when no row can be one. A site that cannot be read is asked about all the
 *  same. */
export function askSiteDelete(
  rows: readonly { path: string; name: string; isDir: boolean }[],
): Promise<{ title: string; message: string } | null> | null {
  const may = rows.filter((r) => (r.isDir ? maybeSiteDir(r.path) : isSiteName(r.name)));
  if (!may.length) return null;
  const held = new Map<string, SiteHeld>();
  return Promise.all(
    may.map(async (r) => {
      const none = { chats: 0, files: false };
      if (!r.isDir) return void held.set(r.path, none);
      try {
        const site = await getBrowserSiteFile(r.path);
        held.set(r.path, { chats: site.chat_count ?? 0, files: !!site.files });
      } catch (err) {
        // 404: a folder of the person's own.
        if (!(err instanceof Error && (err as { status?: number }).status === 404)) held.set(r.path, none);
      }
    }),
  ).then(() => siteDeleteAsk(rows, held));
}

/** A site enters Recents when it is opened, or a chat is started or opened
 *  on it (default D8) — never on a page visit. Its row shows the site key. */
export function noteSiteOpened(path: string): void {
  void recordRecentOpen(siteDoor(path), siteLabel(basename(path)));
}

/** The chat door on `target` (`session` empty: a new chat), in the panel. */
function openChat(target: string, session: string): void {
  const url = chatUrl(target, session);
  const h = host();
  if (h?.openHref) h.openHref(url);
  else void navigateUrl(url);
}

/** Start a new task on a site: a chat in its folder. */
export function newTaskOnSite(path: string): void {
  noteSiteOpened(path);
  openChat(path, "");
}

/** Open chat `session`, started on the site at `path`: a chat of its folder
 *  (of an old site file's: the folder holding it). */
export function openSiteChat(path: string, session: string): void {
  noteSiteOpened(path);
  openChat(isSiteName(path) ? path.slice(0, path.lastIndexOf("/")) || "/" : path, session);
}

/** WHAT A SITE'S FOLDER ADDS TO A FOLDER'S MENU (D1816), its row's and its own:
 *  the site itself, first. */
export function siteFolderRows(path: string): MenuEntry[] {
  const external = async () => {
    const url = await siteFileUrl(path);
    if (url) openInDefaultBrowser(url);
  };
  return [
    ...(browserTabsLive() ? [{ label: "Open site", icon: MenuIcons.open, onClick: () => void openSite(path) }] : []),
    { label: "Open in default browser", icon: MenuIcons.openWith, onClick: () => void external() },
  ];
}

/** The site at `path` in a browser tab, on its last page. */
async function openSite(path: string): Promise<void> {
  const data = await getBrowserSiteFile(path).catch(() => null);
  const url = siteOpenUrl(data, basename(path));
  if (!url) return;
  noteSiteOpened(path);
  openSiteInTab(url, data?.profile?.id ?? null);
}

/** An old site FILE's rows. */
export function siteMenuRows(path: string): { open: MenuEntry[]; link: MenuEntry[] } {
  const href = urlForFsPath(path);
  const external = async () => {
    const url = await siteFileUrl(path);
    if (url) openInDefaultBrowser(url);
  };
  const copy = async () => {
    const url = await siteFileUrl(path);
    if (url && (await copyToClipboard(url))) notify({ title: "Link copied", tone: "info" });
  };
  return {
    open: [
      // The site: a browser tab in its profile where tabs are live, the site
      // card elsewhere (SiteFileGate, Preview.tsx).
      { label: "Open", icon: MenuIcons.open, onClick: () => void navigateUrl(href) },
      {
        label: "Open in New Tab",
        icon: MenuIcons.newTab,
        onClick: () => {
          if (!openInNewTab(href)) window.open(href, "_blank", "noopener");
        },
      },
      { label: "Open in default browser", icon: MenuIcons.openWith, onClick: () => void external() },
      { label: "New task here", icon: MenuIcons.sparkle, onClick: () => newTaskOnSite(path) },
    ],
    link: [{ label: "Copy link", icon: MenuIcons.copyPath, onClick: () => void copy() }],
  };
}

export interface ProfileRowsOpts {
  /** After Edit profile saved (a rename moves the folder). */
  onSaved?: (p: BrowserProfile) => void;
  /** After the profile was deleted. */
  onDeleted?: () => void;
}

/** A new browser tab in `profileId` on the start page (D1740), at the end
 *  of the strip. */
export function newBrowserTabIn(profileId: string): void {
  const ui = browserProfileUi();
  if (!ui) return;
  noteProfileUsed(profileId);
  host()?.openPage(ui.startUrl(profileId), { newTab: true });
}

/** A profile folder's own rows: Open · New browser tab · Edit profile, and
 *  Delete profile… (the profiles' own confirm, never a plain trash). */
export function profileMenuRows(p: BrowserProfile, opts: ProfileRowsOpts = {}): { open: MenuEntry[]; remove: MenuEntry[] } {
  const ui = browserProfileUi();
  return {
    open: [
      { label: "Open", icon: MenuIcons.open, onClick: () => void navigateUrl(urlForFsPath(p.path), { isDir: true }) },
      ...(ui && browserTabsLive() ? [{ label: "New browser tab", icon: MenuIcons.newTab, onClick: () => newBrowserTabIn(p.id) }] : []),
      ...(ui ? [{ label: "Edit profile", icon: MenuIcons.rename, onClick: () => ui.dialog({ kind: "edit", id: p.id, onSaved: opts.onSaved }) }] : []),
    ],
    remove: ui
      ? [
          {
            label: "Delete profile…",
            icon: MenuIcons.trash,
            onClick: () =>
              ui.dialog({
                kind: "delete",
                id: p.id,
                onDeleted: () => {
                  void profilesChanged();
                  opts.onDeleted?.();
                },
              }),
          },
        ]
      : [],
  };
}

/** New Folder in the browser folder: the Add profile dialog. False when the
 *  dialog is not to be had (the caller keeps its own New Folder). */
export function addProfileInstead(): boolean {
  const ui = browserProfileUi();
  if (!ui) return false;
  ui.dialog({ kind: "add" });
  return true;
}
