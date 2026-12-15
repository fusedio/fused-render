// Fetches the App Doctor checklist for the status dot (AppDoctorStatusDot.tsx),
// on BOTH surfaces that show it (shell/AppPage.tsx tab trigger,
// apps/explorer/EntryActionsMenu.tsx) — one fetch policy, not two.
//
// The report is a full content scan of the app folder, so it must never
// block or delay the page it decorates: the fetch starts in an effect (after
// the caller's own first paint, never during render), runs once per app open
// (keyed on `dir` — no polling, no re-fetch on an unrelated re-render), and a
// failure or a slow response just leaves the dot in its neutral "not known
// yet" state rather than surfacing anywhere else. Same rule app_doctor.py's
// own docstring states about a doctor that must never crash the thing it
// reviews — a doctor that slows an app down is just as unwelcome.
//
// ONE CACHE PER FOLDER, shared by every reader in the document: the last
// report each folder's dot saw (`peekAppDoctorChecks`, synchronous — a menu
// row reads it, never fetching on a right-click) and the request in flight
// (`appDoctorChecks`, so two readers of one folder ride one scan).
import { useEffect, useState, useSyncExternalStore } from "react";
import { getAppDoctor, type AppCheck } from "@platform/lib/api";

const lastSeen = new Map<string, AppCheck[]>();
const inFlight = new Map<string, Promise<AppCheck[] | null>>();
const listeners = new Set<() => void>();

/** `dir`'s checks: the request already in flight for it, else a new passive
 *  (`fetch: false`) one. Null when it fails. Fills the cache. */
export function appDoctorChecks(dir: string): Promise<AppCheck[] | null> {
  const pending = inFlight.get(dir);
  if (pending) return pending;
  const p = getAppDoctor(dir, { fetch: false }).then(
    (r) => {
      lastSeen.set(dir, r.checks);
      for (const l of listeners) l();
      return r.checks;
    },
    () => null,
  );
  inFlight.set(dir, p);
  void p.finally(() => {
    if (inFlight.get(dir) === p) inFlight.delete(dir);
  });
  return p;
}

/** The last checks any reader saw for `dir`, or null — never fetches. */
export function peekAppDoctorChecks(dir: string): AppCheck[] | null {
  return lastSeen.get(dir) ?? null;
}

/** `peekAppDoctorChecks`, kept current: a dot that shows what is known and
 *  starts nothing. */
export function useCachedAppDoctorChecks(dir: string): AppCheck[] | null {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => peekAppDoctorChecks(dir),
  );
}

/** `checks` from `dir`'s App Doctor report, or null while unknown — not
 *  fetched yet, or the fetch failed. */
export function useAppDoctorChecks(dir: string | null): AppCheck[] | null {
  const [checks, setChecks] = useState<AppCheck[] | null>(null);
  useEffect(() => {
    setChecks(null);
    if (!dir) return;
    let alive = true;
    // The passive variant: this dot decorates a page, it is never the
    // modal's own "load", so it must not force a git fetch on every app open.
    // A failure leaves the dot as it was — unknown, nothing else affected.
    void appDoctorChecks(dir).then((c) => {
      if (alive && c) setChecks(c);
    });
    return () => {
      alive = false;
    };
  }, [dir]);
  return checks;
}
