// WHAT THIS WINDOW'S BROWSER-TAB HOST CAN DO, for the UI (D1810, SPEC BT-36).
// Native says it in its hello; the host's document keeps it and every tab
// frame reads it there. A control that needs a capability is not drawn without
// it: no native host at all (a plain browser, a phone, an embed), a hello not
// in yet and an older native all read as "none".
import { useSyncExternalStore } from "react";
import { NO_BROWSER_CAPS, type BrowserCaps } from "./browser-native";
import { BROWSER_CAPS_EVENT, workspaceHost } from "./workspace-bridge";

export function browserCaps(): BrowserCaps {
  try {
    return workspaceHost()?.browser?.caps?.() ?? NO_BROWSER_CAPS;
  } catch {
    return NO_BROWSER_CAPS; // the host is gone
  }
}

function follow(changed: () => void): () => void {
  window.addEventListener(BROWSER_CAPS_EVENT, changed);
  return () => window.removeEventListener(BROWSER_CAPS_EVENT, changed);
}

/** The capabilities, live. The same object until native says otherwise. */
export function useBrowserCaps(): BrowserCaps {
  return useSyncExternalStore(follow, browserCaps, () => NO_BROWSER_CAPS);
}
