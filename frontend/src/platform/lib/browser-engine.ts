// THE BROWSER ENGINE, FETCHED IN THE BACKGROUND (D1762): what a browser tab
// and the Settings row say while the app gets the engine that suits this
// Mac, and the polling that keeps the words current. Plain words only.

import { useEffect, useState } from "react";
import { getChromiumWindows, retryEngineDownload, type ChromiumEngineStatus, type EngineDownload } from "@platform/lib/api";

export interface EngineNote {
  title: string;
  line?: string;
  /** "retry": Try again (POST retry); "restart": the D1749 relaunch. */
  action?: "retry" | "restart";
}

/** What to say about the engine fetch, or null when there is nothing to
 *  say (the preference off, nothing to fetch, an engine already in use). Pure. */
export function engineNote(engine: ChromiumEngineStatus | null | undefined, appName: string): EngineNote | null {
  const dl: EngineDownload | undefined = engine?.download;
  if (!engine || !dl) return null;
  if (dl.restart) {
    return { title: "The browser engine is ready", line: `Restart ${appName} to use browser tabs.`, action: "restart" };
  }
  if (engine.state === "ready") return null;
  switch (dl.state) {
    case "downloading":
    case "verifying": {
      const pct = typeof dl.percent === "number" ? ` ${Math.max(0, Math.min(100, Math.round(dl.percent)))}%` : "";
      return {
        title: `Getting the browser engine…${pct}`,
        line: "Browser tabs work once it's ready. Everything else works now.",
      };
    }
    case "failed":
      return dl.offline
        ? { title: "You're offline", line: "The browser engine downloads when you're back online.", action: "retry" }
        : { title: "Couldn't get the browser engine", line: dl.error ?? undefined, action: "retry" };
    default:
      return null;
  }
}

/** How often to ask again: often while it moves, slowly while it waits for
 *  the network, never once it settled. Pure. */
export function pollDelay(dl: EngineDownload | undefined): number | null {
  if (!dl) return null;
  if (dl.state === "downloading" || dl.state === "verifying") return 1000;
  if (dl.state === "failed" && dl.offline) return 15_000;
  return null;
}

/** The engine's status, kept current while a fetch runs (`active`: only
 *  where it is shown), and Try again. `engine` is null until the first
 *  answer, or on a server without the endpoint. */
export function useEngineStatus(active: boolean): { engine: ChromiumEngineStatus | null; retry: () => void } {
  const [engine, setEngine] = useState<ChromiumEngineStatus | null>(null);
  // Bumped by Try again: the polling starts over from the new state.
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!active) return;
    let dead = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      let next: ChromiumEngineStatus | null = null;
      try {
        next = (await getChromiumWindows()).engine ?? null;
      } catch {
        next = null;
      }
      if (dead) return;
      setEngine(next);
      const wait = pollDelay(next?.download);
      if (wait !== null) timer = setTimeout(() => void tick(), wait);
    };
    void tick();
    return () => {
      dead = true;
      if (timer) clearTimeout(timer);
    };
  }, [active, round]);
  const retry = () => {
    void retryEngineDownload()
      .catch(() => null)
      .finally(() => setRound((n) => n + 1));
  };
  return { engine, retry };
}
