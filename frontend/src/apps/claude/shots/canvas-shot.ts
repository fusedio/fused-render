// A PICTURE FROM THE CANVAS PAGE (apps/canvases/CanvasWorkspace). The
// workbench frame is cross-origin, so no chat can photograph it; the host
// relays to the frame, which captures with its own tools and hands the bytes
// back — nothing is uploaded anywhere, the picture exists only to be attached.
//
// `what` picks the picture: "canvas" is the flow graph as the viewport shows
// it; "udf" is ONE node's output (the node whose file the chat is on). A chat
// offers only the targets its host lists.
//
// The page hands its own `requestCanvasShot` to the shot responder
// (canvas-page-shot-responder), which answers the asks that come for it.
//
// `by` says WHO is asking — the user at the Screenshot seat, or the agent's
// `canvas_screenshot` tool — so the host's scrim over the workbench can name
// the asker ("Capturing canvas…" against "Claude is looking at the canvas…"),
// and so the native still can trust a user's click as proof the window is in
// front where `document.hasFocus()` would lie (canvas-shot-native.ts). It
// never changes WHAT is captured.
//
// HOW THE BYTES COME BACK: `postMessage` structured-clones a Blob — the
// receiving window gets its own copy of the bytes, origin notwithstanding —
// so the frame's answer carries the picture itself, no data URL, no upload.

export type CanvasShotWhat = "canvas" | "udf";
/** Who asked: the reader at the seat, or the model's tool. */
export type CanvasShotBy = "user" | "agent";
/** What the picture really is (D1471, F6): the cropped graph, one node's
 *  output, or the whole frame when no crop could be had. */
export type CanvasShotFraming = "graph" | "node" | "whole-frame";
export type CanvasShotAnswer =
  | {
      ok: true;
      blob: Blob;
      framing?: CanvasShotFraming;
      /** A caveat about the picture, for the asker's eyes (D1472: a still of a
       *  hidden window may show an older state). */
      note?: string;
    }
  | { ok: false; error: string; refusal?: boolean; /** platform/lib/fixes id. */ fix?: string };
export interface CanvasShot {
  /** `udf` names the node for `what: "udf"`; omitted, the host uses the node
   *  this chat is on (the agent's `canvas_screenshot` tool may name any).
   *  `by` defaults to "user". */
  capture(what: CanvasShotWhat, udf?: string, by?: CanvasShotBy): Promise<CanvasShotAnswer>;
  /** What this page may be asked for. */
  targets: readonly CanvasShotWhat[];
}
