// The folders the selected expert lives in (platform/lib/expert-places.ts; GET /api/experts/<id>/places), shared
// by the two columns that show them (components/ChatPane.tsx a folder's chat and its header,
// components/ExpertPane.tsx the Folders and This folder tabs): one poll while either reads, every 2 s while a
// turn is going there or a folder's chat is open and every 5 s otherwise, never while the page is hidden. An
// expert that lives nowhere is never read.
import { useEffect, useSyncExternalStore } from "react";
import type { Expert } from "@platform/lib/experts";
import { placesApi, type ExpertPlace } from "@platform/lib/expert-places";
import { isPageHidden } from "@platform/lib/pause-while-hidden";
import { navigateUrl } from "@platform/lib/router";
import { askConfirm } from "../dialogs/ask";
import { useBotsRoute } from "../hooks/useBotsRoute";
import { botHref, parseBotsPath } from "../routes";
import { actExpert, errMsg, showBanner } from "./store";

const cache = new Map<string, ExpertPlace[]>();
const listeners = new Set<() => void>();
const readers = new Map<string, number>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlight = new Map<string, Promise<void>>();
/** Experts with a folder's chat open on the page (usePlacesWatch). */
const watched = new Map<string, number>();

const emit = () => { for (const l of [...listeners]) l(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

const busy = (rows: ExpertPlace[] | undefined): boolean => !!rows && rows.some((p) => p.working || p.tasks_running > 0);

/** Read them now. One read in flight per expert; a failed one keeps what was shown (nothing, the first time: a
 *  server without the route has no folders). `fresh`: a read that started before the caller's change does not
 *  count, so one more follows it. */
export function refreshPlaces(id: string, fresh = false): Promise<void> {
  const going = inFlight.get(id);
  if (going) return fresh ? going.then(() => refreshPlaces(id)) : going;
  const p = placesApi.list(id).then(
    (rows) => {
      // The same answer keeps its identity: nothing re-renders on a quiet tick.
      if (JSON.stringify(cache.get(id)) === JSON.stringify(rows)) return;
      cache.set(id, rows);
      emit();
    },
    () => { if (!cache.has(id)) { cache.set(id, []); emit(); } },
  ).finally(() => { inFlight.delete(id); });
  inFlight.set(id, p);
  return p;
}

function arm(id: string): void {
  if (timers.has(id) || !readers.get(id)) return;
  timers.set(id, setTimeout(() => {
    timers.delete(id);
    if (!readers.get(id)) return;
    void (isPageHidden() ? Promise.resolve() : refreshPlaces(id)).then(() => arm(id));
  }, busy(cache.get(id)) || watched.get(id) ? 2000 : 5000));
}

/** A folder's chat is open: a turn can start there at any moment and a short one would come and go between two
 *  idle reads, so the read keeps the busy pace while `on`. */
export function usePlacesWatch(id: string, on: boolean): void {
  useEffect(() => {
    if (!on) return;
    watched.set(id, (watched.get(id) || 0) + 1);
    // The idle timer already armed would wait out its 5 s: start the faster one now.
    const t = timers.get(id);
    if (t) { clearTimeout(t); timers.delete(id); }
    arm(id);
    return () => {
      const left = (watched.get(id) || 1) - 1;
      if (left > 0) watched.set(id, left); else watched.delete(id);
    };
  }, [id, on]);
}

/** The expert's folders (latest activity first), or null until the first read answers. Read only while `on`. */
export function usePlaces(id: string, on: boolean): ExpertPlace[] | null {
  useEffect(() => {
    if (!on || !id) return;
    readers.set(id, (readers.get(id) || 0) + 1);
    void refreshPlaces(id).then(() => arm(id));
    return () => {
      const left = (readers.get(id) || 1) - 1;
      if (left > 0) { readers.set(id, left); return; }
      readers.delete(id);
      const t = timers.get(id);
      if (t) { clearTimeout(t); timers.delete(id); }
    };
  }, [id, on]);
  const get = () => (on ? cache.get(id) ?? null : null);
  return useSyncExternalStore(subscribe, get, get);
}

/** The folder the URL names for this expert (`/bots/<id>/<folder>`): `pid` its id (null on the main chat), `place`
 *  its row once the read has it, `places` the expert's folders (null until read; never read for an expert that
 *  lives nowhere and has none open). */
export function useOpenPlace(s: Expert | undefined, lives: boolean): { pid: string | null; place: ExpertPlace | undefined; places: ExpertPlace[] | null } {
  const route = useBotsRoute();
  const pid = s && route.kind === "bot" && route.id === s.id ? route.place || null : null;
  const places = usePlaces(s?.id || "", !!s && (lives || !!pid));
  return { pid, place: pid ? places?.find((p) => p.id === pid) : undefined, places };
}

/** A folder action, then a fresh read of the folders and of the expert's row; a refusal's sentence goes to the
 *  banner. Resolves undefined on failure. */
export async function actOnPlaces<T>(id: string, call: () => Promise<T>, sticky = false): Promise<T | undefined> {
  let failed = "";
  const r = await actExpert(() => call().catch((e) => { failed = errMsg(e); return undefined; }));
  // A refusal worth reading (it is working there) stays up until dismissed: the page's next poll would take a
  // passing banner down first.
  if (failed) showBanner(failed, { sticky });
  await refreshPlaces(id, true);
  return failed ? undefined : r;
}

/** The expert leaves one folder, after a confirm: its chat there and what it knows about that folder go to the
 *  trash folder, what it learned for everywhere stays. A folder of it open on the page returns to its main chat.
 *  Resolves true when it left. */
export async function removePlace(s: Pick<Expert, "id" | "name">, p: Pick<ExpertPlace, "id" | "name">): Promise<boolean> {
  const text = `${s.name}'s chat there and what it knows about that folder move to the trash folder. What it learned for everywhere stays.`;
  if (!(await askConfirm(`Remove ${p.name}?`, text, "Remove"))) return false;
  const left = await actOnPlaces(s.id, () => placesApi.remove(s.id, p.id).then(() => true), true);
  if (!left) return false;
  const at = parseBotsPath(location.pathname);
  if (at.kind === "bot" && at.id === s.id && at.place === p.id) void navigateUrl(botHref(s.id, location.search), { replace: true });
  return true;
}
