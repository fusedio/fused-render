// THE RIGHT PANEL'S WIDTH (SPEC §56 WS-17), per viewer: the layout document's
// `workspace.rightWidth` (platform/lib/ui-layout, shell/ui_layout.py), the
// sidebarstate.ts pattern — a live value in memory that a drag moves on every
// pointermove, written to the document once, when the drag completes.
import { useSyncExternalStore } from "react";
import { getUiLayout, patchUiLayout, subscribeUiLayout, WS_PANEL_WIDTH_MAX, WS_PANEL_WIDTH_MIN } from "@platform/lib/ui-layout";

/** The panel's floor (the explorer pane's `MIN_W`) and the width it opens at
 *  when nothing was dragged. */
export const PANEL_MIN_W = WS_PANEL_WIDTH_MIN;
export const PANEL_DEFAULT_W = 480;

function stored(): number {
  const w = getUiLayout().workspace?.rightWidth;
  return typeof w === "number" && Number.isFinite(w) ? Math.max(PANEL_MIN_W, Math.min(WS_PANEL_WIDTH_MAX, w)) : PANEL_DEFAULT_W;
}

let live: number | null = null;
let seeded: number | null = null;
const listeners = new Set<() => void>();

export function getPanelWidth(): number {
  if (live === null) live = seeded = stored();
  return live;
}

// A late layout hydrate (or another window's write) re-seeds only a width
// nobody has moved since.
subscribeUiLayout(() => {
  if (live === null || live !== seeded) return;
  const fresh = stored();
  if (fresh === live) return;
  live = seeded = fresh;
  listeners.forEach((fn) => fn());
});

/** Move the live width; `persist` once the drag completes. */
export function setPanelWidth(px: number, persist = false): void {
  const w = Math.round(Math.max(PANEL_MIN_W, Math.min(WS_PANEL_WIDTH_MAX, px)));
  if (w !== live) {
    live = w;
    listeners.forEach((fn) => fn());
  }
  if (persist) {
    seeded = w;
    patchUiLayout((d) => ({ ...d, workspace: { rightWidth: w } }));
  }
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function usePanelWidth(): number {
  return useSyncExternalStore(subscribe, getPanelWidth, getPanelWidth);
}

// THE PANEL CHAT'S DETACHED SIZE (owner, 2026-12-07: "drag the sidebar header
// to get into a pinned floating window, remember size"; panel-detach): the
// size of the last chat dragged out of the panel into a floating window, per
// viewer — the layout document's `wsDetachedChat`, beside the rail cards'
// dragged sizes and in their shape. Written only when the reader resizes a
// dragged-out window (useCardMove `commitBox`), and only the side the resize
// changed; the next drag-out opens at it instead of the panel's own size.
// Unset until the first such resize: the drag-out itself writes nothing
// (panel-detach "THE SIZE").
export function getDetachedSize(): { width: number; height: number } | null {
  const s = getUiLayout().wsDetachedChat;
  return s && Number.isFinite(s.width) && Number.isFinite(s.height) ? { width: s.width, height: s.height } : null;
}

/** `changed`: the sides the reader's resize moved. An untouched side keeps
 *  the document's own (read inside the updater, so a replay onto the
 *  server's copy keeps that copy's — RailPeek's docked resize does the same);
 *  the resized box only when nothing is remembered. */
export function setDetachedSize(size: { width: number; height: number }, changed: { width: boolean; height: boolean } = { width: true, height: true }): void {
  const got = { width: Math.round(size.width), height: Math.round(size.height) };
  patchUiLayout((d) => {
    const prev = d.wsDetachedChat;
    const width = changed.width || !prev ? got.width : prev.width;
    const height = changed.height || !prev ? got.height : prev.height;
    return prev?.width === width && prev?.height === height ? d : { ...d, wsDetachedChat: { width, height } };
  });
}
