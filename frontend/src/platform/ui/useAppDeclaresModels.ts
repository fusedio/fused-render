// Whether an app folder declares AI models (`[tool.fused-render.app.models]`),
// for the two places that only need the yes/no: the app page's Models tab
// (shell/AppPage.tsx) and the app menu's "AI models" row
// (apps/explorer/EntryActionsMenu.tsx). Same policy as useAppDoctorChecks: the
// read starts in an effect, never blocks a paint, is cached per folder (a
// menu row peeks it synchronously, never fetching on a right-click) and a
// failure just leaves the answer unknown (null).
import { useEffect, useState, useSyncExternalStore } from "react";
import { fetchAppModelOverview } from "@platform/lib/api";

const lastSeen = new Map<string, boolean>();
const inFlight = new Map<string, Promise<boolean | null>>();
const listeners = new Set<() => void>();

/** Reads (or rides the in-flight read of) `dir`'s declaration. Null on failure. */
export function appDeclaresModels(dir: string): Promise<boolean | null> {
  const pending = inFlight.get(dir);
  if (pending) return pending;
  const p = fetchAppModelOverview(dir).then(
    (ov) => {
      lastSeen.set(dir, !!ov.declares);
      for (const l of listeners) l();
      return !!ov.declares;
    },
    () => null,
  );
  inFlight.set(dir, p);
  void p.finally(() => {
    if (inFlight.get(dir) === p) inFlight.delete(dir);
  });
  return p;
}

export function peekAppDeclaresModels(dir: string): boolean | null {
  return lastSeen.get(dir) ?? null;
}

/** The cached answer for `dir`, kept current; starts nothing by itself. */
export function useCachedAppDeclaresModels(dir: string): boolean | null {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => peekAppDeclaresModels(dir),
  );
}

/** `dir`'s answer, fetched after first paint; null while unknown. */
export function useAppDeclaresModels(dir: string | null): boolean | null {
  const [declares, setDeclares] = useState<boolean | null>(dir ? peekAppDeclaresModels(dir) : null);
  useEffect(() => {
    setDeclares(dir ? peekAppDeclaresModels(dir) : null);
    if (!dir) return;
    let alive = true;
    void appDeclaresModels(dir).then((d) => {
      if (alive && d !== null) setDeclares(d);
    });
    return () => {
      alive = false;
    };
  }, [dir]);
  return declares;
}
