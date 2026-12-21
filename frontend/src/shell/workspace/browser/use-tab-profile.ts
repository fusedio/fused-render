// WHICH PROFILE A BROWSER TAB'S PAGE IS IN (D1741, SPEC BT-15). A view's
// profile is fixed when native makes it, so the page waits for the profile
// list (one local read, bounded) before it attaches its view: the tab's own
// profile, else the default one — written into the tab's address, so every
// later comparison reads it. A profile the list no longer has: the page shows
// "This profile was deleted" instead of loading (`gone`).
//
// Off (no profiles route, an engine without them, native saying no): ready at
// once with the address's own profile (null for every tab made before
// profiles), so the tab behaves exactly as it did.
import { useEffect, useMemo, useState } from "react";
import {
  defaultProfileId,
  profileById,
  profilesOn,
  useBrowserProfiles,
  whenProfilesKnown,
} from "@platform/lib/browser-profiles";
import { BROWSER_PROFILES_NATIVE_EVENT, type WorkspaceBrowserApi } from "@platform/lib/workspace-bridge";
import { adoptIdOf, browserPageUrl, keptOf, profileOf, webUrlOf } from "./browser-lib";

export interface TabProfile {
  /** The view may be made now. */
  ready: boolean;
  /** The profile it is made in (null: the shared store). */
  profile: string | null;
  /** Profiles are on here: the circle shows. */
  on: boolean;
  /** The tab's profile no longer exists. */
  gone: boolean;
}

/** How long a page waits for the list before it makes its view anyway. */
const WAIT_MS = 3000;

/** Did native say it keeps profiles apart (null: not said)? Followed live. */
export function useNativeProfiles(api: WorkspaceBrowserApi | null): boolean | null {
  const read = () => {
    try {
      return api?.profilesNative?.() ?? null;
    } catch {
      return null;
    }
  };
  const [v, setV] = useState(read);
  useEffect(() => {
    if (!api) return;
    const on = () => setV(read());
    window.addEventListener(BROWSER_PROFILES_NATIVE_EVENT, on);
    on();
    return () => window.removeEventListener(BROWSER_PROFILES_NATIVE_EVENT, on);
  }, [api]);
  return v;
}

/** Can native record for "Watch me" (false: it cannot)? Followed live. */
export function useNativeWatch(api: WorkspaceBrowserApi | null): boolean | null {
  const read = () => {
    try {
      return api?.watchNative?.() ?? null;
    } catch {
      return null;
    }
  };
  const [v, setV] = useState(read);
  useEffect(() => {
    if (!api) return;
    const on = () => setV(read());
    window.addEventListener(BROWSER_PROFILES_NATIVE_EVENT, on);
    on();
    return () => window.removeEventListener(BROWSER_PROFILES_NATIVE_EVENT, on);
  }, [api]);
  return v;
}

export function useTabProfile(api: WorkspaceBrowserApi | null): TabProfile {
  const store = useBrowserProfiles();
  const native = useNativeProfiles(api);
  const own = useMemo(() => profileOf(location.href), []);
  const [known, setKnown] = useState(() => !api || store.status === "ready" || store.status === "off");
  useEffect(() => {
    if (known) return;
    let live = true;
    void whenProfilesKnown(WAIT_MS).then(() => live && setKnown(true));
    return () => {
      live = false;
    };
  }, [known]);

  const on = profilesOn(store) && native !== false;
  // Fixed the first time the list is known: the view's profile for its life.
  const [fixed, setFixed] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (!known || fixed !== undefined) return;
    setFixed(on ? (own ?? defaultProfileId()) : own);
  }, [known, fixed, on, own]);

  // A tab from before profiles: its profile (the default) written into its
  // address, everything else kept as it stands (an adopted view's id too).
  useEffect(() => {
    if (!api || !fixed || own || profileOf(location.href)) return;
    const href = location.href;
    history.replaceState(history.state, "", browserPageUrl(webUrlOf(href), { ...keptOf(href), profile: fixed, adopt: adoptIdOf(href) }));
  }, [api, fixed, own]);

  const profile = fixed ?? null;
  const gone = on && !!profile && store.status === "ready" && !profileById(profile, store);
  return { ready: fixed !== undefined, profile, on, gone };
}
