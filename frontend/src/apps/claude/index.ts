// TYPES ONLY from `./ClaudeChat`. A VALUE re-export here would put the whole
// native chat — and its markdown stack — back into the static graph of every
// host that imports this barrel, which is exactly what `ChatMount`'s
// `React.lazy` boundary exists to keep out of the shell's entry chunk.
export type { ClaudeChatProps, ChatParamsSource, ClaudeAsk } from "./ClaudeChat";
export { ChatMount, preloadChat, type ChatMountProps } from "./ChatMount";
export type { AnnPage } from "./ann/types";
// The skeleton a host shows while it is still deciding whether a chat goes in
// a box (the tasks wall resolving a card's folder) — the same one ChatMount's
// own `Suspense` shows, so the two waits look like one.
export { ChatFramePlaceholder } from "./ChatPlaceholder";

/** WHERE A DRAFT ROW'S PRESS GOES — the New task card, from every view
 *  (Akshil, 2026-09-16), and where its "Back to chat" lands. Re-exported so the
 *  Tasks page presses the same rule the chat's own Recent list does: a draft row
 *  that opened two different places from two views would be two behaviours to
 *  learn. Leaf helpers, so this costs the shell chunk nothing but the
 *  functions. */
export { draftChatUrl, draftHref } from "./ui/list-rows";

/** The canvas page's shot contract and the framed chat's ask (`shots/canvas-shot`). */
export {
  CANVAS_SHOT_FROM_PARENT,
  requestCanvasShotFromParent,
  type CanvasShot,
  type CanvasShotAnswer,
  type CanvasShotBy,
  type CanvasShotFraming,
  type CanvasShotWhat,
} from "./shots/canvas-shot";

/** The shot viewer, for a host that draws a framed chat's pictures itself
 *  (CanvasWorkspace `fused-shot-view`). */
export { ShotViewer } from "./ui/ShotViewer";
export type { Viewable } from "./ui/attachApi";
