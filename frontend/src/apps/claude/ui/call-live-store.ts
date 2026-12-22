// THE LIVE VIEW'S QUIET EXTRAS (D1798): mentions of the person, what is on
// screen, the call's sensitivity. They ride the pills answer (`call_live`),
// which the panel chat's pills hook polls every second while a tab listens;
// the live listening view (shell ListenLive) is mounted elsewhere, so the
// hook files them here, by site, and the view reads them.
import { useSyncExternalStore } from "react";
import { sameCallLive, type CallLive } from "./call-questions-lib";

let bySite: ReadonlyMap<string, CallLive> = new Map();
const listeners = new Set<() => void>();
const emit = (next: ReadonlyMap<string, CallLive>) => {
  bySite = next;
  for (const l of [...listeners]) l();
};

export function setCallLive(site: string, live: CallLive | null): void {
  if (!site) return;
  const was = bySite.get(site) ?? null;
  if (sameCallLive(was, live)) return;
  const next = new Map(bySite);
  if (live) next.set(site, live);
  else next.delete(site);
  emit(next);
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
const snap = () => bySite;

/** The extras for the listening tab's site — or, when the view names its site
 *  another way, the one site that has any. */
export function callLiveFor(map: ReadonlyMap<string, CallLive>, site: string | null): { site: string; live: CallLive } | null {
  if (site && map.has(site)) return { site, live: map.get(site)! };
  if (map.size === 1) {
    const [k, v] = [...map][0];
    return { site: k, live: v };
  }
  return null;
}

export function useCallLive(site: string | null): { site: string; live: CallLive } | null {
  return callLiveFor(useSyncExternalStore(subscribe, snap, snap), site);
}

/** Test seam. */
export function resetCallLive(): void {
  emit(new Map());
}
