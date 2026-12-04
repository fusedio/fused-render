// THE NEW-TAB MODIFIER CLICK (SPEC §56 WS-51, D1557), the one rule both the
// workspace's link listener (shell/workspace workspace-lib `newTabClickUrl`) and
// a row that handles its own click (`takeNewTabClick`, workspace-bridge) ask:
// the primary button with the platform's new-tab modifier — ⌘ on macOS, Ctrl
// elsewhere, with or without Shift — and never Alt (a download in a browser).
// Pure and import-free, so the DOM-free workspace-lib can share it.

export interface NewTabClickGesture {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export function isNewTabModClick(e: NewTabClickGesture, isMac: boolean): boolean {
  if (e.button !== 0 || e.altKey) return false;
  return isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}
