// WHAT A NEW TAB LISTS, the React half shared by its two faces — the strip's
// + menu (NewTabMenu, the host's document) and the `/new-tab` page (NewTab, a
// tab's document): the stores read into newtab-lib's plain input, a row's
// glyph, and the desk stamp an opened app or canvas leaves (the host's).
import { useEffect, useRef, useState } from "react";
import { appIconUrl, getHomeApps, openCurrentApp, openCurrentAppEntry } from "@platform/lib/api";
import { hrefFor } from "@platform/lib/appEntry";
import { useThemedIconSrc } from "@platform/lib/app-icon-src";
import { allBookmarks, isBookmarkMissing } from "@platform/lib/bookmarks";
import { useBookmarksVersion } from "@platform/lib/hooks";
import { VIEW_PREFIX } from "@platform/lib/router";
import { announceCurrentAppsChanged } from "@platform/lib/tasksChanged";
import { AppStar } from "@platform/ui/AppStar";
import { loadRecents, recentFsPath, useRecentsVersion } from "@apps/explorer/lib/recents";
import {
  FIXED_WORKBENCH_ENVS,
  canvasNameFromPath,
  canvasPagePath,
  envInfo,
  getCanvasesStatus,
  isEnvSlug,
  isKnownEnv,
  listCanvases,
} from "@apps/canvases/api";
import { useWorkbenchEnvs } from "@apps/canvases/EnvChip";
import { useCanvasesFeature } from "@apps/canvases/feature-flag";
import { announceDeskChanged, canvasRowHref, useDeskAppsOrdered } from "@shell/CurrentAppsSection";
import { appOpenUrl, appPageUrl } from "@shell/current-apps-lib";
import { TabIcon } from "./TabStrip";
import {
  NEW_TAB_MENU_FILL_MAX,
  type NewTabCatalog,
  type NewTabCatalogItem,
  type NewTabCatalogState,
  type NewTabIcon,
  type NewTabInput,
} from "./newtab-lib";
import { favouritePageUrl, type DeskStamp } from "./workspace-lib";

/** The environment label of a canvas address, else null. */
function canvasEnvLabel(url: string): string | null {
  const q = url.search(/[?#]/);
  const c = canvasNameFromPath(q === -1 ? url : url.slice(0, q));
  return c ? envInfo(c.env).tag : null;
}

/** The desk, the favourites and the recent files, as newtab-lib takes them;
 *  re-read whenever one of the stores says it changed — and the desk again
 *  on each new `deskNonce` (a caller that outlives the lists it shows). */
export function useNewTabInput(home: string, deskNonce = 0): NewTabInput {
  useRecentsVersion();
  useBookmarksVersion();
  const canvasesOn = useCanvasesFeature();
  const desk = useDeskAppsOrdered(true, deskNonce);
  // Re-drawn when a status read names the deployments (their labels); read
  // once only when a row is a named deployment's canvas.
  useWorkbenchEnvs(desk.some((a) => !!a.canvas && !FIXED_WORKBENCH_ENVS.includes(a.canvas.env)));
  return {
    home,
    canvasesOn,
    desk: desk.map((a) => ({
      path: a.path,
      name: a.name,
      // An app opens ITSELF, its entry page (`appOpenUrl`, D1595); a canvas
      // its editor, else (an unknown environment) the clone's folder page.
      href: a.canvas ? (canvasRowHref(a) ?? appPageUrl(a.path)) : appOpenUrl(a),
      iconUrl: a.iconUrl,
      at: a.at ?? null,
      exists: a.exists,
      entry: a.entry,
      canvas: a.canvas ? { envLabel: isEnvSlug(a.canvas.env) ? envInfo(a.canvas.env).tag : a.canvas.env } : null,
    })),
    // Each on the page it opens (workspace-lib `favouritePageUrl`): one saved
    // while a chat was a pane of its page opens the page, not that chat.
    favourites: allBookmarks().map((b) => {
      const url = favouritePageUrl(b.url);
      return {
        id: b.id,
        name: b.name,
        url,
        icon: b.icon,
        fsPath: url.startsWith(VIEW_PREFIX) ? recentFsPath(url) : null,
        envLabel: canvasEnvLabel(url),
        missing: isBookmarkMissing(b.id),
      };
    }),
    recents: loadRecents().entries.map((r) => ({ url: r.url, fsPath: recentFsPath(r.url), title: r.title, openedAt: r.openedAt })),
  };
}

/** The newest of EVERY app, as Home's apps row reads them (recently opened
 *  first, then the workspace's by recency), one past the + menu's cap. */
async function readAppsCatalog(): Promise<{ state: NewTabCatalogState; items: NewTabCatalogItem[] }> {
  const { apps } = await getHomeApps(NEW_TAB_MENU_FILL_MAX + 1);
  return {
    state: "read",
    items: apps.map((a) => ({
      path: a.path,
      // The folder's name, as its desk row will read once it is opened.
      name: a.name,
      href: hrefFor(a),
      iconUrl: a.icon ? appIconUrl(a.icon, a.icon_mtime) : null,
      canvas: null,
    })),
  };
}

/** The account's canvases in the default environment, newest update first,
 *  as Home's Canvases card reads them; signed out, none can be listed. */
async function readCanvasesCatalog(): Promise<{ state: NewTabCatalogState; items: NewTabCatalogItem[] }> {
  const status = await getCanvasesStatus();
  const env = isKnownEnv(status, status.workbench_env) ? status.workbench_env : null;
  // No CLI or no environment: there are no canvases to list here.
  if (!status.cli_found || !env) return { state: "read", items: [] };
  if (!status.logged_in) return { state: "signed-out", items: [] };
  const { canvases } = await listCanvases(env);
  const label = envInfo(env, status).tag;
  return {
    state: "read",
    items: canvases
      .slice()
      .sort((a, b) => (b.updated_at ?? b.mtime ?? 0) - (a.updated_at ?? a.mtime ?? 0))
      .slice(0, NEW_TAB_MENU_FILL_MAX + 1)
      .map((c) => ({ path: env + "/" + c.name, name: c.name, href: canvasPagePath(env, c.name), iconUrl: null, canvas: { envLabel: label } })),
  };
}

type CatalogKind = "apps" | "canvases";
const READERS: Record<CatalogKind, typeof readAppsCatalog> = { apps: readAppsCatalog, canvases: readCanvasesCatalog };

/** THE + MENU'S LISTS PAST THE DESK (D1701): for each kind `want` names (the
 *  desk holds none of it), its whole list, read again on each new `nonce`
 *  (each opening of the menu). The last answer stays while the next is
 *  read, so only the first read says "loading". */
export function useNewTabCatalog(
  want: { apps: boolean; canvases: boolean },
  nonce: number,
): { catalog: NewTabCatalog; state: Record<CatalogKind, NewTabCatalogState> } {
  const [got, setGot] = useState<Partial<Record<CatalogKind, { state: NewTabCatalogState; items: NewTabCatalogItem[] }>>>({});
  const asked = useRef<Record<CatalogKind, number>>({ apps: 0, canvases: 0 });
  useEffect(() => {
    let alive = true;
    for (const kind of ["apps", "canvases"] as const) {
      if (!want[kind]) continue;
      const seq = ++asked.current[kind];
      READERS[kind]().then(
        (r) => alive && seq === asked.current[kind] && setGot((g) => ({ ...g, [kind]: r })),
        () => alive && seq === asked.current[kind] && setGot((g) => ({ ...g, [kind]: { state: "failed", items: [] } })),
      );
    }
    return () => {
      alive = false;
    };
    // `want` is two flags: read again when one turns on, or on a new opening.
  }, [want.apps, want.canvases, nonce]);
  return {
    catalog: { apps: want.apps ? (got.apps?.items ?? null) : null, canvases: want.canvases ? (got.canvases?.items ?? null) : null },
    state: { apps: got.apps?.state ?? "loading", canvases: got.canvases?.state ?? "loading" },
  };
}

/** An app or canvas opened in a tab is opened on the desk too, as the
 *  sidebar's row does it: the stamp is what orders these lists (and it
 *  clears the row's unread dot). The host stamps every such open itself
 *  (WorkspaceHost, workspace-lib `deskOpenStamp`) — the + menu and the
 *  `/new-tab` page no longer do. Every sidebar hears it: the other
 *  documents' by the storage nudge, THIS document's by the event — the host
 *  is beside the sidebar, where a storage write is never heard.
 *
 *  An `entry` stamp is a page that may be an app's entry page (D1595): the
 *  server decides, puts the app on the desk if it is not there and stamps
 *  it; a page that is no entry changes nothing and is announced to no one. */
export function stampDeskOpen(stamp: DeskStamp): void {
  const announce = (at: number) => {
    announceDeskChanged(at);
    announceCurrentAppsChanged();
  };
  if (stamp.kind === "entry") {
    void openCurrentAppEntry(stamp.path).then(
      (r) => {
        if (r.opened && r.opened_at !== null) announce(r.opened_at);
      },
      () => undefined,
    );
    return;
  }
  void openCurrentApp(stamp.path).then(
    (r) => announce(r.opened_at),
    () => undefined,
  );
}

export function RowIcon({ icon }: { icon: NewTabIcon }) {
  // An app's own icon.svg follows the theme as the sidebar's does.
  const src = useThemedIconSrc("kind" in icon ? icon.src : null);
  return (
    <span className="ws-newtab-ico" aria-hidden="true">
      {"emoji" in icon ? (
        <span className="ws-newtab-emoji">{icon.emoji}</span>
      ) : icon.kind === "app" && !src ? (
        // A project with no icon of its own: the sidebar row's generic mark
        // (CurrentAppRow's AppStar), not the strip's window glyph.
        <AppStar className="ws-newtab-star" />
      ) : (
        <TabIcon tab={{ kind: icon.kind, icon: src, canvas: icon.canvas, home: false }} />
      )}
    </span>
  );
}
