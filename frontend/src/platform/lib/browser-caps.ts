// WHICH BROWSER CONTROLS THIS DOCUMENT DRAWS (D1810, SPEC BT-36), from two
// answers to "what can be done with a browser tab":
//  - the SERVER's (`serverBrowserCaps`): what the app around this server can
//    do. The chat's side works through it (its tools drive the app's tab, a
//    call's questions are asked of the server), so it follows this one in any
//    window, one with no tab host included;
//  - the HOST's (`browserCaps`): what this window's own native half said in
//    its hello. The tab bar and the strip follow it. No native half (a plain
//    browser, a phone, an embed): none of them.
// A control whose capability is missing is not drawn, and nothing is said.
import { useSyncExternalStore } from "react";
import { NO_BROWSER_CAPS, serverBrowserCaps, type BrowserCaps } from "./browser-native";
import { BROWSER_CAPS_EVENT, workspaceHost } from "./workspace-bridge";

/** This window's tab host's; the server's word until its hello. */
export function browserCaps(): BrowserCaps {
  try {
    return workspaceHost()?.browser?.caps?.() ?? NO_BROWSER_CAPS;
  } catch {
    return NO_BROWSER_CAPS; // the host is gone
  }
}

export interface BrowserGates {
  /** SERVER. The panel chat asks for pills and a call's questions. */
  chatAsks: boolean;
  /** SERVER. Suggestion pills, in the chat and on a tab's page. */
  pills: boolean;
  /** HOST. The ear, the Listening pill, the strip's mark, the live view
   *  (native's own events). The Browser switch counts too (`listenOffered`). */
  listen: boolean;
  /** HOST. The site-permissions control and its remembered-Allow line. */
  sitePermissions: boolean;
  /** HOST. The camera / microphone in-use marks. */
  inUse: boolean;
  /** HOST. The sharing mark. */
  sharing: boolean;
  /** HOST. "A chat is using this tab". */
  driven: boolean;
}

export function browserGates(server: BrowserCaps, host: BrowserCaps): BrowserGates {
  return {
    chatAsks: server.drive || server.listen,
    pills: server.drive,
    listen: host.listen,
    sitePermissions: host.perm,
    inUse: host.media,
    sharing: host.share,
    driven: host.drive,
  };
}

function follow(changed: () => void): () => void {
  window.addEventListener(BROWSER_CAPS_EVENT, changed);
  return () => window.removeEventListener(BROWSER_CAPS_EVENT, changed);
}

/** The gates, live: the host's hello can come late, or again. */
export function useBrowserGates(): BrowserGates {
  return browserGates(serverBrowserCaps(), useSyncExternalStore(follow, browserCaps, browserCaps));
}
