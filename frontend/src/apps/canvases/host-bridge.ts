// The canvas page framed by an editor's webview (the VS Code extension's
// canvas panel, `?embed=1`): a cross-origin parent that cannot read this
// page's URL or reach the same-origin workspace bridge, so the node the page
// stands on is told to it over postMessage, and it may ask for a node:
//   page → parent { type: "fused-host-selection", udfName, file }  on every
//                 change of the page's node (null, null: the whole canvas)
//   parent → page { type: "fused-host-select", udfName }  select that node
//                 in the workbench (null: deselect and fit the canvas)
// Only a `vscode-webview://` parent is spoken to, with its exact origin as
// the target and the only origin heard: any other site framing the page
// learns nothing and steers nothing.

export const HOST_SELECTION_MESSAGE = "fused-host-selection";
export const HOST_SELECT_MESSAGE = "fused-host-select";

const HOST_ORIGIN_PREFIX = "vscode-webview://";

/** The parent origin to speak to, or null when the page is not framed by an
 *  editor webview in embed mode. `ancestorOrigins[0]` is the direct parent's
 *  origin (Chromium, which the editor runs on); without it nothing is sent. */
export function hostBridgeOrigin(opts: {
  embed: boolean;
  framed: boolean;
  ancestorOrigins: ArrayLike<string> | null | undefined;
}): string | null {
  if (!opts.embed || !opts.framed) return null;
  const parent = opts.ancestorOrigins && opts.ancestorOrigins.length > 0 ? opts.ancestorOrigins[0] : null;
  if (typeof parent !== "string" || !parent.startsWith(HOST_ORIGIN_PREFIX)) return null;
  // An opaque or malformed origin ("vscode-webview://" alone) is no host.
  if (parent.length === HOST_ORIGIN_PREFIX.length) return null;
  return parent;
}

/** The parent's ask to select a node, or null when `data` is not one. */
export function hostSelectAsk(data: unknown): { udfName: string | null } | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  if (record.type !== HOST_SELECT_MESSAGE) return null;
  const udfName = record.udfName;
  if (udfName === null) return { udfName: null };
  if (typeof udfName !== "string" || !udfName.trim()) return null;
  return { udfName };
}
