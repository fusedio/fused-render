// A TAB'S MODE SWITCH ONTO ANOTHER TAB'S PAGE, the host's half (SPEC §56
// WS-46; D1551). WorkspaceHost hands in its strip and its tab ops; this
// decides, so it can be tested with stub frames.
//
// The other tab is SHOWN (the one history step); when it must also change
// mode, its PAGE is asked to switch by its own path (`WS_SWITCH_MODE_EVENT`:
// its editor flushed first, a failed flush leaving it on its mode) — never
// re-navigated over unsaved edits. Only a frame with no page to ask (not
// loaded, or nobody there answered) is loaded on the mode's URL instead.
import { WS_SWITCH_MODE_EVENT } from "@platform/lib/workspace-bridge";
import { canvasNameFromPath } from "@apps/canvases/api";
import { planModeSwitch } from "./workspace-lib";

export interface ModeSwitchHost {
  /** The strip: each tab's id and url, Home at 0. */
  ids(): string[];
  urls(): string[];
  /** The tab whose frame `win` is (-1: none). */
  selfOf(win: Window): number;
  activeId(): string;
  /** Tab `id`'s frame: its window and whether its page has loaded; null
   *  when no frame is mounted for it. */
  frame(id: string): { win: Window | null; loaded: boolean } | null;
  /** Navigate tab `id` (`replace`: inside its frame, no history entry). */
  navigateTab(id: string, url: string, replace: boolean): void;
  activate(id: string, how: "push" | "none"): void;
  close(id: string): void;
}

/** ASK A TAB'S PAGE TO SWITCH ITS MODE (`mode`; "" its default): true when a
 *  page there took the ask (`detail.taken`) — it switches now, after the
 *  switch it is making, or not at all when its flush refused. False: nobody
 *  answered (no explorer view mounted, a frame mid-navigation). */
export function askPageModeSwitch(win: Window | null, mode: string): boolean {
  if (!win) return false;
  try {
    const detail = { mode, taken: false };
    const Ctor = (win as Window & typeof globalThis).CustomEvent;
    win.dispatchEvent(new Ctor(WS_SWITCH_MODE_EVENT, { detail }));
    return detail.taken === true;
  } catch {
    return false;
  }
}

/** SHOW TAB `id`, on mode `mode` when that is not null (`navigate`: the URL
 *  that mode stands on, for a frame with no page to ask). One push. */
export function showOnMode(h: ModeSwitchHost, id: string, mode: string | null, navigate: string | null): void {
  const f = h.frame(id);
  // Nothing loaded there, so nothing to flush: it loads (or mounts) there.
  if (mode !== null && navigate && !f?.loaded) h.navigateTab(id, navigate, false);
  h.activate(id, "push");
  if (mode !== null && f?.loaded && !askPageModeSwitch(f.win, mode) && navigate) h.navigateTab(id, navigate, true);
}

/**
 * THE FRAME'S QUESTION (workspace-bridge `takeModeSwitch`): `url` is where
 * the switch would put the tab whose frame is `win`. False: no other tab is
 * on that page — the switch happens in place.
 *   - an ask: that tab is shown (`showOnMode`), and the asking tab is left as
 *     it is;
 *   - `dry`: only answered;
 *   - `settle`: the asking tab's page found its `_mode` names a mode it does
 *     not offer (TabModeUrl). Its URL named no page of its own, so it goes as
 *     WS-46 puts back a tab that stood nowhere: it closes, the other tab
 *     shown when it was the shown one. (Kept, the URL would still say Git;
 *     put back, it would land on the same stale URL again.)
 */
export function takeModeSwitch(
  h: ModeSwitchHost,
  win: Window,
  url: string,
  defaultMode: string,
  how?: "dry" | "settle",
): boolean {
  const self = h.selfOf(win);
  if (self < 0) return false;
  const plan = planModeSwitch(h.urls(), self, url, defaultMode);
  if (!plan) return false;
  if (how === "dry") return true;
  const ids = h.ids();
  const other = ids[plan.index];
  if (how === "settle") {
    const id = ids[self];
    if (id === h.activeId()) h.activate(other, "none");
    h.close(id);
    return true;
  }
  showOnMode(h, other, plan.mode, plan.navigate);
  return true;
}

/** Prefer the same environment, then any open catalog. Keep its filters and
 * scroll position. Activate before closing so close records one history step
 * and the editor frame can finish its pending writes via the normal close path. */
export function returnToCatalog(h: ModeSwitchHost, win: Window): boolean {
  const self = h.selfOf(win);
  const ids = h.ids();
  if (self <= 0 || ids[self] !== h.activeId()) return false;
  const urls = h.urls();
  const canvas = canvasNameFromPath(urls[self].split(/[?#]/)[0]);
  if (!canvas) return false;
  let target = -1;
  for (const [index, url] of urls.entries()) {
    if (url.split(/[?#]/)[0] !== "/canvases") continue;
    if (target === -1) target = index;
    if (new URL(url, "http://localhost").searchParams.get("env") === canvas.env) {
      target = index;
      break;
    }
  }
  if (target === -1) return false;
  h.activate(ids[target], "none");
  h.close(ids[self]);
  return true;
}
