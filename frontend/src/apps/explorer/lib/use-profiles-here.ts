// The browser profiles, for an explorer view that needs them (D1742): read
// only when `on` — a view at or under `<fused_dir>/browser/`, or a site file —
// so no other listing asks the server about profiles (with the switch on,
// that first read makes the browser folder).
import { useCallback, useSyncExternalStore } from "react";
import { knownProfiles, profilesOn, profilesState, subscribeProfiles, type BrowserProfile, type ProfilesState } from "@platform/lib/browser-profiles";
import { browserTabsLive } from "@apps/explorer/lib/browser-rows";

const IDLE: ProfilesState = { status: "idle", data: null, picked: null };
const idle = () => IDLE;
const none = () => () => {};

export interface ProfilesHere {
  /** Every profile the server lists (for the avatars; missing ones included). */
  known: BrowserProfile[];
  /** Profiles are usable here: the server has them on and browser tabs are
   *  live in this window. Off: profile folders are plain folders (with their
   *  avatar) and site files open their card. */
  live: boolean;
}

export function useProfilesHere(on: boolean): ProfilesHere {
  const subscribe = useCallback((fn: () => void) => (on ? subscribeProfiles(fn) : none()), [on]);
  const s = useSyncExternalStore(subscribe, on ? profilesState : idle, on ? profilesState : idle);
  return { known: on ? knownProfiles(s) : [], live: on && profilesOn(s) && browserTabsLive() };
}
