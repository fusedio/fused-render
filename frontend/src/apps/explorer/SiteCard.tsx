// THE SITE CARD (D1742, SPEC BT-16): what a site file (`<site>.fusedsite`)
// shows instead of its JSON — the site, its title, its last page and visit,
// the chats started on it (each opens that chat), its recent pages, and the
// ways to open it. One component, three homes: the file's own page when
// browser tabs are not live here (App.tsx), its preview in the explorer
// (Preview.tsx) and a card's peek of it (the same page with `_preview=1`).
//
// On the fallback chassis (`.metadata-card`, the card FallbackPreview draws)
// and stock buttons: no CSS of its own. Every string from the file came from a
// web page: shown as text, never as markup (the server cleaned it too).
import { useEffect, useState } from "react";
import { getBrowserSiteFile, type BrowserSiteFile } from "@platform/lib/api";
import { basename, formatMtimeFull, timeAgo } from "@platform/lib/format";
import { Button } from "@platform/shadcn/ui/button";
import { ProfileAvatar } from "@platform/ui/ProfileAvatar";
import { SiteTile } from "@platform/ui/SiteTile";
import { recentPages, siteChats, siteLabel, siteOpenUrl } from "@apps/explorer/lib/browser-entries";
import { browserTabsLive, noteSiteOpened, openInDefaultBrowser, openSiteChat } from "@apps/explorer/lib/browser-rows";

type Load = { status: "loading" } | { status: "ok"; data: BrowserSiteFile } | { status: "error" };

/** Read a site file (again when `path` or `epoch` changes). */
export function useSiteFile(path: string, epoch = 0): Load {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  useEffect(() => {
    let live = true;
    setLoad({ status: "loading" });
    getBrowserSiteFile(path).then(
      (data) => live && setLoad(data && typeof data === "object" ? { status: "ok", data } : { status: "error" }),
      () => live && setLoad({ status: "error" }),
    );
    return () => {
      live = false;
    };
  }, [path, epoch]);
  return load;
}

const LIST_CLASS = "m-0 flex list-none flex-col gap-0.5 p-0";
const ITEM_CLASS = "min-w-0 overflow-hidden text-ellipsis whitespace-nowrap";

export function SiteCard({
  path,
  compact = false,
  onOpen,
  epoch,
}: {
  path: string;
  /** A peek: the head and the facts only, no lists and no buttons. */
  compact?: boolean;
  /** "Open": a browser tab in the file's profile (shown only while browser
   *  tabs are live here). Absent: no Open. */
  onOpen?: (url: string, data: BrowserSiteFile) => void;
  /** Bump to read the file again. */
  epoch?: number;
}) {
  const load = useSiteFile(path, epoch);
  const fallbackSite = siteLabel(basename(path));
  const data = load.status === "ok" ? load.data : null;
  const site = data?.site || fallbackSite;
  const url = siteOpenUrl(data, fallbackSite);
  const live = browserTabsLive();
  const chats = siteChats(data);
  const pages = recentPages(data?.visits, 10);
  const lastSeen = data?.last ? (timeAgo(data.last) ?? "") : "";

  return (
    <div className="metadata-stack" data-site-card="">
      <div className="metadata-card">
        <div className="mb-4 flex items-center gap-3">
          <SiteTile site={site} size={32} />
          <div className="min-w-0">
            <div className={"text-base font-semibold " + ITEM_CLASS}>{site}</div>
            {data?.title && data.title !== site && <div className={"text-[13px] text-muted-foreground " + ITEM_CLASS}>{data.title}</div>}
          </div>
        </div>
        {load.status === "loading" ? (
          <p className="m-0 text-muted-foreground">Loading…</p>
        ) : load.status === "error" ? (
          <p className="m-0 text-muted-foreground">This site file could not be read.</p>
        ) : (
          <dl>
            {data?.profile && (
              <>
                <dt>Profile</dt>
                <dd className="flex items-center gap-1.5 break-normal">
                  <ProfileAvatar name={data.profile.name} colour={data.profile.colour} size={16} />
                  {data.profile.name}
                </dd>
              </>
            )}
            <dt>Last page</dt>
            <dd>{data?.last_url || "None yet"}</dd>
            <dt>Last visit</dt>
            <dd title={formatMtimeFull(data?.last)}>{lastSeen || "None yet"}</dd>
          </dl>
        )}
        {!compact && data && chats.length > 0 && (
          <section className="mb-4" aria-label="Chats started here">
            <div className="mb-1 text-muted-foreground">Chats started here</div>
            <ul className={LIST_CLASS}>
              {chats.map((c) => (
                <li key={c.id} className="min-w-0">
                  <Button
                    variant="ghost"
                    size="xs"
                    className="-ml-2 max-w-full justify-start"
                    title={c.lastUrl || undefined}
                    onClick={() => openSiteChat(path, c.id, data.profile ? path.slice(0, path.lastIndexOf("/")) : null)}
                  >
                    <span className={ITEM_CLASS}>{c.title || c.lastUrl || c.id}</span>
                    {c.started > 0 && <span className="text-muted-foreground">{timeAgo(c.started)}</span>}
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {!compact && data && pages.length > 0 && (
          <section className="mb-4" aria-label="Recent pages">
            <div className="mb-1 text-muted-foreground">Recent pages</div>
            <ul className={LIST_CLASS}>
              {pages.map((v) => (
                <li key={v.url} className={ITEM_CLASS} title={v.url}>
                  {v.title || v.url}
                  {v.last > 0 && <span className="text-muted-foreground"> · {timeAgo(v.last)}</span>}
                </li>
              ))}
            </ul>
          </section>
        )}
        {!compact && url && (
          <div className="flex flex-wrap gap-2">
            {live && onOpen && data && (
              <Button
                size="sm"
                onClick={() => {
                  noteSiteOpened(path);
                  onOpen(url, data);
                }}
              >
                Open
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={() => openInDefaultBrowser(url)}>
              Open in default browser
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
