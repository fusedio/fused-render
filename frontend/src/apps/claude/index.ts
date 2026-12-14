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
// A chat-only target's noun, stat ahead of its mount (the workspace panel's
// home following the tab): a leaf module, no pane chrome.
export { primePaneNoun } from "./pane/known-nouns";
// The active tab's home and place, for the panel's Recent chats (D1672): a
// leaf module, the context alone.
export { PanelHomeContext, type PanelHome } from "./ui/panel-home";

/** WHERE A DRAFT ROW'S PRESS GOES — the New task card, from every view
 *  (Akshil, 2026-09-16), and where its "Back to chat" lands. Re-exported so the
 *  Tasks page presses the same rule the chat's own Recent list does: a draft row
 *  that opened two different places from two views would be two behaviours to
 *  learn. Leaf helpers, so this costs the shell chunk nothing but the
 *  functions. */
export { draftChatUrl, draftHref } from "./ui/list-rows";

/** The canvas page's shot contract (`shots/canvas-shot`). */
export {
  type CanvasShot,
  type CanvasShotAnswer,
  type CanvasShotBy,
  type CanvasShotWhat,
} from "./shots/canvas-shot";
