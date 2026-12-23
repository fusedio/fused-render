// THE SITES OF BROWSER TABS WHOSE PAGE IS NOT LOADED (D1816, SPEC BT-42): after
// a restart only the shown tab has a page to say which site it is on, and the
// rail lists every tab's site. The host asks the server, which alone names a
// site's file (contract §1), once per address.
import { useEffect, useRef, useState } from "react";
import { getBrowserSite } from "@platform/lib/api";
import { browserFeatureOn } from "@platform/lib/browser-flag";
import { profileById, profilesOn, useBrowserProfilesWhile } from "@platform/lib/browser-profiles";
import { blankLike, profileOf, webUrlOf } from "./browser-lib";

/** Tab address → its site's file, for each of `urls` (`/browser` addresses)
 *  the server has answered. */
export function useWebSites(urls: readonly string[]): ReadonlyMap<string, string> {
  const store = useBrowserProfilesWhile(browserFeatureOn());
  const on = !!store && profilesOn(store);
  const [sites, setSites] = useState<ReadonlyMap<string, string>>(() => new Map());
  const asked = useRef(new Set<string>());
  const key = JSON.stringify(urls);
  // A profile renamed, deleted or made the default names other files: every
  // answer so far goes, one still on its way included (it holds the old set).
  const profiles = JSON.stringify([store?.data?.default, store?.data?.profiles.map((p) => [p.id, p.path, p.missing])]);
  const askedFor = useRef(profiles);
  useEffect(() => {
    if (askedFor.current !== profiles) {
      askedFor.current = profiles;
      asked.current = new Set();
      setSites(new Map());
    }
    if (!on) return;
    const mine = asked.current;
    for (const url of JSON.parse(key) as string[]) {
      const web = webUrlOf(url);
      if (!web || blankLike(url) || mine.has(url)) continue;
      // A deleted profile's tab: the server would answer with the default's.
      const profile = profileOf(url);
      if (profile && !profileById(profile, store)) continue;
      mine.add(url);
      getBrowserSite(profile, web).then(
        ({ path }) => {
          if (path && mine === asked.current) setSites((m) => new Map(m).set(url, path));
        },
        // Asked again the next time the tabs change.
        () => void mine.delete(url),
      );
    }
  }, [on, key, profiles]);
  return sites;
}
