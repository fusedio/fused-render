// OPENING A SITE (D1742, D1816, SPEC BT-16; contract §4): its folder in a
// profile (or an old `<site>.fusedsite` file) opened anywhere in a tab — a
// click in a listing, Recents, a typed path — unless its files were asked for
// (`SITE_FOLDER_SEARCH`), where browser tabs are live in this window becomes a
// browser tab IN PLACE:
// this tab turns into `/browser?url=<its last page, else the site>&profile=
// <the profile whose folder holds it, else the default>`. Elsewhere (browser
// tabs off, a plain browser, a WebKit window, a peek or an embed) the site's
// own page shows, which renders the site card (Preview.tsx).
//
// The same interception as `.fused` / `.fusedbot` (App.tsx): before the view
// mounts, so nothing flashes. A folder in a profile that is no site (the
// person's own) is the server's 404 and lists as ever.
import { useEffect, useState, type ReactNode } from "react";
import { getBrowserSiteFile } from "@platform/lib/api";
import {
  browserProfileUi,
  defaultProfileId,
  noteProfileUsed,
  profileById,
  profilesOn,
  whenProfilesKnown,
} from "@platform/lib/browser-profiles";
import { basename } from "@platform/lib/format";
import { IS_EMBED, IS_PREVIEW, IS_SNAPSHOT, navigateUrl } from "@platform/lib/router";
import { asksListing, siteLabel, siteOpenUrl, isSiteName } from "@apps/explorer/lib/browser-entries";
import { browserTabsLive, noteSiteOpened } from "@apps/explorer/lib/browser-rows";
import { maybeSiteDir } from "@platform/lib/web-chat";

/** Might this open become a browser tab (decided once the profiles are known)? */
export function siteFileMayRedirect(fsPath: string | null): boolean {
  if (!fsPath || IS_EMBED || IS_PREVIEW || IS_SNAPSHOT) return false;
  return (isSiteName(basename(fsPath)) || (maybeSiteDir(fsPath) && !asksListing(location.search))) && browserTabsLive();
}

/** Where `fsPath` opens as a browser tab, or null (the card shows instead). */
async function browserTabFor(fsPath: string): Promise<string | null> {
  await whenProfilesKnown();
  const ui = browserProfileUi();
  if (!ui || !profilesOn() || !browserTabsLive()) return null;
  let data = null;
  try {
    data = await getBrowserSiteFile(fsPath);
  } catch {
    // No site there (gone, a folder of the person's own): its own view says so.
    return null;
  }
  const url = siteOpenUrl(data, siteLabel(basename(fsPath)));
  if (!url) return null;
  const own = data.profile?.id;
  const profile = own && profileById(own) ? own : defaultProfileId();
  noteProfileUsed(profile);
  return ui.pageUrl(url, profile);
}

export function SiteFileGate({ fsPath, children }: { fsPath: string; children: ReactNode }) {
  const [verdict, setVerdict] = useState<"pending" | "card">("pending");
  useEffect(() => {
    let live = true;
    setVerdict("pending");
    void browserTabFor(fsPath).then((target) => {
      if (!live) return;
      if (!target) return setVerdict("card");
      // Opening the site is what puts it in Recents (default D8).
      noteSiteOpened(fsPath);
      void navigateUrl(target, { replace: true, stay: true }).then((went) => live && !went && setVerdict("card"));
    });
    return () => {
      live = false;
    };
  }, [fsPath]);
  if (verdict === "card") return <>{children}</>;
  // App.tsx's RouteFallback: a spinner and no words, for the beat it takes.
  return (
    <div className="preview-resolving">
      <span className="mode-icon-spinner" />
    </div>
  );
}
