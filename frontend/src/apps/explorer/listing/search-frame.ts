// Is the path box drawn in TABS MODE — inside a workspace tab frame
// (`IS_WS_FRAME`, router.ts)? There its leading glyph is a magnifier BUTTON
// that opens search, and the trailing Search button is not drawn at all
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

/**
 * Does a FOLDER's view other than its listing (its Git view, say) wear the
 * path box in the bar? In a tab frame, yes: the bar is then the one a file
 * page and the folder's own listing wear — box, mode control, `⋮` — so a
 * switch between Listing and Git moves nothing (Preview.tsx mounts the box,
 * FileSearchField `folder`). Everywhere else the folder's other views keep the
 * plain crumb strip, as on main. Only the view that owns the explorer's bar
 * (`actionsInTopbar`), and never a remote location's cache copy.
 */
export function folderViewWearsBox(view: {
  inFrame: boolean;
  isDir: boolean;
  mode: string;
  ownsBar: boolean;
  remote: boolean;
}): boolean {
  return view.inFrame && view.isDir && view.mode !== "_listing" && view.ownsBar && !view.remote;
}
