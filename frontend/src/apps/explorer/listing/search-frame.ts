// Is the path box drawn in TABS MODE — inside a workspace tab frame
// (`IS_WS_FRAME`, router.ts)? There its leading glyph is a magnifier BUTTON
// that opens search, and the Search button drops its `⌘L` hint
// (SearchField.tsx). Outside a frame the box is exactly what it always was.
//
// A function over the router's constant rather than the constant itself, only
// so a test can draw both forms in one process: IS_WS_FRAME is read once, at
// module load, from the frame element, and a shared `bun test` run may have
// loaded the router long before a given suite sets anything up.
import { IS_WS_FRAME } from "@platform/lib/router";

let override: boolean | null = null;

export function searchInWsFrame(): boolean {
  return override ?? IS_WS_FRAME;
}

/** Tests only: force the answer (`null` restores the real one). */
export function setSearchInWsFrameForTest(value: boolean | null): void {
  override = value;
}
