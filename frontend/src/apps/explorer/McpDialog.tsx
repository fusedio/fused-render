// THE MCP COMPANION'S FRAME. `mcp` (the folder's MCP manifest and tools,
// templates/mcp) is framed on the app page's MCP tab (shell/AppPage.tsx)
// through `McpFrame` and `folderModeSrc` below. (It was once a dialog off the
// explorer's kebab; that door moved to the app page.)
//
// The document is the template rendered through /render with `_file` aimed at
// the FOLDER (the manifest covers the app, not a page — lib/dir-mode's whole
// argument). The folder listing's pane still lists MCP as a pane mode.
import { withNoFocus } from "@platform/lib/frame-focus";

/** A folder-bound template's document (`mcp`, `git`) aimed at `folder`:
 *  `_file` is the folder, `_noopen=1` so the render is not recorded as an app
 *  open, and no focus grab on load. */
export function folderModeSrc(templatePath: string, folder: string): string {
  return withNoFocus(
    `/render?path=${encodeURIComponent(templatePath)}` +
      `&_file=${encodeURIComponent(folder)}&_noopen=1`,
  );
}

/** The MCP template's frame — the app page's MCP tab. */
export function McpFrame({ src, className }: { src: string; className: string }) {
  return <iframe className={className} src={src} title="MCP" />;
}
