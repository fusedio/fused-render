// A TAB'S URL SAYS WHAT IT SHOWS (SPEC §56 WS-25, WS-46; D1551): mounted by
// Preview's TemplatePreview IN A WORKSPACE TAB ONLY — off the flag, and in the
// panel's frames, it is never rendered, so nothing here runs.
//
//  - Once nothing is still being asked, a `_mode` the page does not offer (an
//    unknown one, a Git whose gate said no) and a `view` the mode shown reads
//    none of (lib/frame-mode-url `keepsView`: an app's own `view` stays)
//    leave the tab's URL — a replace in the
//    layout phase, so the fallback and its URL land in one paint (the host's
//    strip and mirror hear it as any replace). Never while a gate is out (the
//    pending placeholder holds the body), never on a failed probe (that is no
//    answer). A `_mode` whose drop would land the tab on a page another tab
//    shows is the host's (`settle`): it named no page of its own, so the tab
//    closes and the other is shown, as WS-46 puts back a tab that stood on
//    none.
//  - THE HOST'S ASK TO SWITCH THIS TAB'S MODE (`WS_SWITCH_MODE_EVENT`: another
//    tab picked a mode onto this page) is taken here (`taken` on the event)
//    and run by the page's own switch (`onSwitch`, Preview's `setMode`): an
//    editor's edits are flushed first, and a flush that fails or times out
//    leaves the mode as it is. A switch already in flight, or a picked mode
//    whose gate is still out, holds the ask (`"wait"`) until it is done.
import { useEffect, useLayoutEffect, useRef } from "react";
import { replaceSearch } from "@platform/lib/router";
import { useUrlVersion } from "@platform/lib/hooks";
import { takeWorkspaceModeSwitch, WS_SWITCH_MODE_EVENT } from "@platform/lib/workspace-bridge";
import { isAppPath, settledModeQuery } from "@apps/explorer/lib/frame-mode-url";

/** What the page did with an asked mode: switched (its flush may still
 *  refuse), will once its switch in flight or the mode's gate is done, or
 *  never (not offered here, or already on it). */
export type ModeAskAnswer = "now" | "wait" | "drop";

export interface TabModeUrlProps {
  /** Every gate the view's modes wait on has answered (a failed probe has
   *  not). */
  settled: boolean;
  /** The modes the page offers, comma-joined (a stable dep). */
  known: string;
  active: string;
  defaultMode: string;
  onSwitch: (mode: string) => ModeAskAnswer;
  /** The host's question (workspace-bridge), and the URL write — the seams a
   *  test stands in for. */
  ask?: typeof takeWorkspaceModeSwitch;
  replace?: (url: string) => void;
}

// The ask held, tried again: kept only while the page says wait.
function runQueued(queued: { current: string | null }, onSwitch: { current: (mode: string) => ModeAskAnswer }): void {
  const m = queued.current;
  if (m !== null && onSwitch.current(m) !== "wait") queued.current = null;
}

export function TabModeUrl({ settled, known, active, defaultMode, onSwitch, ask = takeWorkspaceModeSwitch, replace = replaceSearch }: TabModeUrlProps) {
  const urlVersion = useUrlVersion();
  const switchRef = useRef(onSwitch);
  switchRef.current = onSwitch;
  const defaultRef = useRef(defaultMode);
  defaultRef.current = defaultMode;
  // The host's ask still waiting on a switch in flight or a pending gate.
  const queued = useRef<string | null>(null);
  useEffect(() => {
    const asked = (e: Event) => {
      const d = (e as CustomEvent<{ mode?: unknown; taken?: boolean } | null>).detail;
      if (!d || typeof d.mode !== "string") return;
      d.taken = true;
      // The latest ask wins; "" is this page's default.
      queued.current = d.mode || defaultRef.current;
      runQueued(queued, switchRef);
    };
    window.addEventListener(WS_SWITCH_MODE_EVENT, asked);
    return () => window.removeEventListener(WS_SWITCH_MODE_EVENT, asked);
  }, []);
  // Every render (the switch ending, a gate landing re-renders the page).
  useEffect(() => runQueued(queued, switchRef));
  useLayoutEffect(() => {
    const modes = known.split(",");
    const search = settledModeQuery(location.search, { inTab: true, settled, known: modes, active, appPage: isAppPath(location.pathname) });
    if (search === null) return;
    const requested = new URLSearchParams(location.search).get("_mode");
    const next = location.pathname + (search ? "?" + search : "");
    if (requested !== null && new URLSearchParams(search).get("_mode") === null && ask(next, defaultMode, "settle")) return;
    replace(next);
  }, [urlVersion, settled, known, active, defaultMode, ask, replace]);
  return null;
}
