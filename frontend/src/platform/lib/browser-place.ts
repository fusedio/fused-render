// WHERE A BROWSER TAB'S NATIVE VIEW GOES — the pure half (apps/browser, fused_render/browser_tabs). A browser tab's
// page (a workspace tab's frame) draws its chrome and an EMPTY box; the desktop app keeps a real Chromium view over
// that box. The page says where its box is, in its own frame's CSS px; the workspace HOST (the window's top document,
// shell/workspace browser-place-host) adds where the frame sits, drops it while anything of the shell would be under
// the view, and posts the result on the native workspace channel:
//
//     "browser:" + JSON.stringify({ id: "<tab id>", rect: { x, y, w, h } | null })
//
// x/y from the window content's top-left, CSS px (never multiplied by devicePixelRatio), whole numbers. `rect: null`
// hides the view (it stays alive off screen). DOM-free so bun can test it.

export interface PlaceRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A browser tab id (fused_render/browser_tabs: `bt_` + 12 hex) — the only ids the host relays. */
export const BROWSER_TAB_ID_RE = /^bt_[0-9a-f]{12}$/;

/** The prefix of the message on the native workspace channel (platform/lib/workspace-bridge WS_NATIVE_HANDLER). */
export const BROWSER_PLACE_PREFIX = "browser:";

/** A rect from the page is plain data from another document: only finite numbers and a positive size count. */
export function asPlaceRect(v: unknown): PlaceRect | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const n = (k: string) => (typeof r[k] === "number" && Number.isFinite(r[k]) ? (r[k] as number) : NaN);
  const x = n("x"), y = n("y"), w = n("w"), h = n("h");
  if ([x, y, w, h].some(Number.isNaN) || w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

function intersect(a: PlaceRect, b: PlaceRect): PlaceRect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const r = Math.min(a.x + a.w, b.x + b.w);
  const bt = Math.min(a.y + a.h, b.y + b.h);
  return r > x && bt > y ? { x, y, w: r - x, h: bt - y } : null;
}

/**
 * The page's box in the WINDOW: `inner` (in the frame's viewport) moved by where the frame's content box sits in the
 * window (`frame`), clipped to that frame — a box scrolled half out of its frame shows only its visible half. Edges are
 * rounded outward to whole CSS px so the view never leaves a hairline of the page's background. Null when nothing of
 * it is visible.
 */
export function placeRect(inner: PlaceRect, frame: PlaceRect): PlaceRect | null {
  const moved = { x: frame.x + inner.x, y: frame.y + inner.y, w: inner.w, h: inner.h };
  const clip = intersect(moved, frame);
  if (!clip) return null;
  const x = Math.floor(clip.x + 1e-6);
  const y = Math.floor(clip.y + 1e-6);
  const w = Math.ceil(clip.x + clip.w - 1e-6) - x;
  const h = Math.ceil(clip.y + clip.h - 1e-6) - y;
  return w >= 1 && h >= 1 ? { x, y, w, h } : null;
}

/** Would a native view at `rect` cover any of `overlays` (shell menus, popovers, dialogs, in window coordinates)? */
export function coversAny(rect: PlaceRect, overlays: readonly PlaceRect[]): boolean {
  return overlays.some((o) => o.w > 0 && o.h > 0 && intersect(rect, o) !== null);
}

/** The message the host posts for tab `id`. */
export function browserPlaceMessage(id: string, rect: PlaceRect | null): string {
  return BROWSER_PLACE_PREFIX + JSON.stringify({ id, rect: rect ? { x: rect.x, y: rect.y, w: rect.w, h: rect.h } : null });
}

export function samePlace(a: PlaceRect | null, b: PlaceRect | null): boolean {
  if (!a || !b) return a === b;
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}
