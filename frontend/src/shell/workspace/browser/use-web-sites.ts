// THE SITES OF BROWSER TABS WHOSE PAGE IS NOT LOADED (D1816, SPEC BT-42): after
// a restart only the shown tab has a page to say which site it is on, and the
// rail lists every tab's site. The host asks the server, which alone names a
// site's file (contract §1), once per address.
import { useEffect, useRef, useState } from "react";
import { getBrowserSite } from "@platform/lib/api";
import { browserFeatureOn } from "@platform/lib/browser-flag";
import { profilesOn, useBrowserProfilesWhile } from "@platform/lib/browser-profiles";
import { blankLike, profileOf, webUrlOf } from "./browser-lib";

/** Tab address → its site's file, for each of `urls` (`/browser` addresses)
 *  the server has answered. */
export function useWebSites(urls: readonly string[]): ReadonlyMap<string, string> {
  const store = useBrowserProfilesWhile(browserFeatureOn());
  const on = !!store && profilesOn(store);
  const [sites, setSites] = useState<ReadonlyMap<string, string>>(() => new Map());
  const asked = useRef(new Set<string>());
  const key = JSON.stringify(urls);
  useEffect(() => {
    if (!on) return;
    for (const url of JSON.parse(key) as string[]) {
      const web = webUrlOf(url);
      if (!web || blankLike(url) || asked.current.has(url)) continue;
      asked.current.add(url);
      getBrowserSite(profileOf(url), web).then(
        ({ path }) => {
          if (path) setSites((m) => new Map(m).set(url, path));
        },
        // Asked again the next time the tabs change.
        () => void asked.current.delete(url),
      );
    }
  }, [on, key]);
  return sites;
}
