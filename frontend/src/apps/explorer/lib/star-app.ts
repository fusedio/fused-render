// Which app, if any, the explorer's ★ is standing on (D1700): the app whose
// FOLDER is open, or whose ENTRY PAGE is. The star reads and writes that app's
// one star (platform/lib/app-star) instead of the address it happens to be on,
// so a star made on the folder, on the page or in the /apps gallery is the
// same star in all three places.
//
// The entry rule is the server's (/api/apps/entry, `app_listing.app_entry`,
// D301) — a filename says nothing under the marker rule. The listing and the
// file view already ask it once per open (Listing.tsx, Preview.tsx); the
// short-lived cache below keeps the star's own ask, and the second copy of the
// star a claimed bar draws (SearchField.tsx), from adding a third and fourth.
import { useEffect, useState } from "react";
import { getAppEntry } from "@platform/lib/api";
import type { StarApp } from "@platform/lib/app-star";
import { canonFsPath, parentFsPath } from "@platform/lib/path-url";

const TTL_MS = 5_000;
const asked = new Map<string, { at: number; entry: Promise<string | null> }>();

function entryOfFolder(dir: string): Promise<string | null> {
  const now = Date.now();
  const hit = asked.get(dir);
  if (hit && now - hit.at < TTL_MS) return hit.entry;
  const entry = getAppEntry(dir).then(
    (r) => (r.entry ? canonFsPath(r.entry) : null),
    // Unreadable, or a copy the block list holds (423): no app to alias.
    () => null,
  );
  asked.set(dir, { at: now, entry });
  return entry;
}

/** The app `fsPath` is the folder or the entry page of, else null. */
export async function resolveStarApp(fsPath: string): Promise<StarApp | null> {
  const p = canonFsPath(fsPath);
  // A page can only be an entry; anything else can only be a folder. One ask
  // either way.
  if (/\.html?$/i.test(p)) {
    const folder = parentFsPath(p);
    const entry = await entryOfFolder(folder);
    return entry !== null && entry === p ? { folder, entry } : null;
  }
  const entry = await entryOfFolder(p);
  return entry !== null ? { folder: p, entry } : null;
}

/** `resolveStarApp` as state: null until it answers, and for anything that is
 *  not an app. Null `fsPath` (a saved view, a shell page) asks nothing. */
export function useStarApp(fsPath: string | null): StarApp | null {
  const [app, setApp] = useState<{ path: string; app: StarApp | null } | null>(null);
  useEffect(() => {
    if (fsPath === null) return;
    let alive = true;
    void resolveStarApp(fsPath).then((a) => {
      if (alive) setApp({ path: fsPath, app: a });
    });
    return () => {
      alive = false;
    };
  }, [fsPath]);
  // Never the previous address's answer while the new one resolves.
  return app !== null && app.path === fsPath ? app.app : null;
}
