// THE PANEL CHAT'S DRAG-OUT, ITS RULES (owner, 2026-12-07: "drag the sidebar
// header to get into a pinned floating window, remember size";
// panel-detach.ts drives it). A press on an empty part of the panel chat's
// head that travels past the rail cards' own threshold (rail-move-lib
// `MOVE_THRESHOLD_PX`) closes the panel, and the chat goes on as a pinned
// window A card — a `task:<key>` free pin — under the pointer until release.
//
//   * WHAT GRABS is a rail window's grab: the head's FIRST ROW (the shared
//     head's `.task-head-row`, rail-move-lib `RAIL_HEAD_SELECTOR`), never a
//     control on it (`MOVE_CONTROL_SELECTOR`: buttons, links, tags, fields,
//     menus). The title's row under it selects and renames, as on the cards.
//   * WHAT CAN GO: a started chat whose task the pulse lists — not the
//     folder's Claude home (no session), not a queued chat (not run yet).
//   * ITS SIZE: the last drag-out's (panel-width `getDetachedSize`), else the
//     panel's own width × height — either inside the viewport, 0 inset (the
//     move lib's bounds, `clampPos` / `floatPlacement`).
//   * WHERE: under the pointer, the press's spot on the head kept in
//     proportion when the window's width differs from the panel's.
//
// Everything here needs no DOM, so each rule is proved on its own
// (panel-detach-lib.test.ts).
import { clampPos, headPress, type MoveTarget, type Pos, type Size } from "@shell/claude-rail/rail-move-lib";
import { PEEK_MAX_WIDTH, PEEK_MIN_HEIGHT, PEEK_MIN_WIDTH, type Box } from "@shell/claude-rail/rail-peek-lib";

export { MOVE_THRESHOLD_PX, pastThreshold } from "@shell/claude-rail/rail-move-lib";

/** The panel chat's grab area: its unified head's first row (ClaudeChat's
 *  `c-task-head`, TaskHead's `.task-head-row`). */
export const PANEL_HEAD_SELECTOR = ".c-task-head > .task-head-row";

/** Did a press land on the grab area itself (not on one of its controls)? */
export function detachHeadPress(el: MoveTarget | null): boolean {
  return headPress(el, PANEL_HEAD_SELECTOR) === "head";
}

/** THE TASK A PANEL CHAT CAN BE DRAGGED OUT AS — its pulse key — or null:
 *  no session (the folder's Claude home), queued (not run yet), or no live
 *  pulse row for it (a pinned task card is drawn off its row). */
export function detachTaskKey(
  sessionId: string | null,
  queued: string | null,
  rows: readonly { key: string; session_id?: string | null; status?: string | null }[],
): string | null {
  if (!sessionId || queued) return null;
  const row = rows.find((r) => r.session_id === sessionId);
  return row && row.status !== "archived" ? row.key : null;
}

/** A size inside the viewport, whole pixels. */
function fit(size: Size, viewport: Size): Size {
  return {
    width: Math.round(Math.max(0, Math.min(size.width, viewport.width))),
    height: Math.round(Math.max(0, Math.min(size.height, viewport.height))),
  };
}

/** THE DETACHED WINDOW'S SIZE (header): the remembered one, else the
 *  panel's — within a card's own bounds (a pin is never drawn wider than
 *  PEEK_MAX_WIDTH, and the panel may be far wider), then inside the
 *  viewport. */
export function detachSize(remembered: Size | null, panel: Size, viewport: Size): Size {
  const want = remembered ?? panel;
  return fit(
    {
      width: Math.min(PEEK_MAX_WIDTH, Math.max(PEEK_MIN_WIDTH, want.width)),
      height: Math.max(PEEK_MIN_HEIGHT, want.height),
    },
    viewport,
  );
}

/** WHERE THE PRESS HOLDS THE WINDOW: the pointer's offset into it — the
 *  press's spot on the panel, its x scaled to the window's width (a narrower
 *  window still has the pointer on its head), its y as it was, inside the
 *  window. */
export function detachGrab(press: { x: number; y: number }, panel: Box, size: Size): { x: number; y: number } {
  const fx = panel.width > 0 ? (press.x - panel.left) / panel.width : 0;
  return {
    x: Math.round(Math.max(0, Math.min(fx, 1)) * size.width),
    y: Math.round(Math.max(0, Math.min(press.y - panel.top, size.height))),
  };
}

/** The window's top-left for the pointer at `pointer`, held at `grab`, fully
 *  inside the viewport. */
export function detachPos(pointer: { x: number; y: number }, grab: { x: number; y: number }, size: Size, viewport: Size): Pos {
  return clampPos({ left: pointer.x - grab.x, top: pointer.y - grab.y }, size, viewport);
}
