// A LINK'S NEW-TAB GESTURES IN A WORKSPACE (SPEC §56 WS-51, D1557): ⌘/Ctrl-click,
// the middle button and a plain click on a `_blank` link, on a link to an in-app
// page, open a tab of the host — what Shift+click on the sidebar does — instead
// of a browser tab or a native window. The rule itself is workspace-lib's
// `newTabClickUrl`; this file puts it on every same-origin document of a
// workspace window. Nothing outside a workspace: the browser keeps them.
//
// WHICH DOCUMENTS. main.tsx installs it in every document that runs this bundle
// under a host (the host, its frames, an embed inside one). Each such document
// also watches its own iframes (a capture `load` listener: `load` does not
// bubble, but every ancestor hears it in the capture phase) and puts the same
// rule on each one it can reach — an app's or a template's `/render` page, a
// preview — on every load, and on theirs in turn. A cross-origin frame (the
// canvas workbench, an external page) and a sandboxed one without
// `allow-same-origin` cannot be reached and are left alone. One marker per
// document, so a frame that also runs this bundle is never given the rule twice.
//
// BUBBLE phase on each document's window, so it runs after the page's own
// handlers: a component that took the press itself (`preventDefault` — a chat's
// path link opening the file's view, a remote link) is left to it, and a row
// that only steps aside on a modified click hands it here.
import { isMac } from "@platform/lib/platform";
import { openInNewTab, topWorkspaceHost } from "@platform/lib/workspace-bridge";
import { newTabClickUrl } from "./workspace-lib";

/** The per-document mark: this window already carries the rule. */
const MARK = "__fusedNewTabClicks";

type Marked = Window & { [MARK]?: true };

/** The anchor a click landed in, read in any realm (no `instanceof`). */
function anchorOf(target: EventTarget | null): HTMLAnchorElement | null {
  const t = target as Element | null;
  if (!t || typeof t.closest !== "function") return null;
  return t.closest("a[href]") as HTMLAnchorElement | null;
}

/** The window of a same-origin iframe we may reach, else null (another
 *  origin, sandboxed without `allow-same-origin`, nothing loaded). */
export function reachableFrameWindow(frame: { contentWindow: Window | null }): Window | null {
  try {
    const w = frame.contentWindow;
    if (!w) return null;
    // Reading another origin's document throws.
    if (!w.document || typeof w.document.addEventListener !== "function") return null;
    return w;
  } catch {
    return null;
  }
}

/** Put the rule on `win`'s document, and watch its iframes. False when it
 *  already carries it. */
export function installNewTabClicksIn(win: Window): boolean {
  const marked = win as Marked;
  try {
    if (marked[MARK]) return false;
    marked[MARK] = true;
  } catch {
    return false;
  }
  const onClick = (e: MouseEvent) => {
    const a = anchorOf(e.target);
    if (!a) return;
    const loc = win.location;
    const url = newTabClickUrl(
      {
        type: e.type,
        button: e.button,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        defaultPrevented: e.defaultPrevented,
        isMac,
        href: a.getAttribute("href"),
        resolved: a.href,
        target: a.getAttribute("target") ?? "",
        download: a.hasAttribute("download"),
      },
      loc.href,
      loc.pathname + loc.search,
    );
    // The host declined (no layout mounted: the setup wizard owns the
    // window): the click stays the browser's.
    if (url === null || !openInNewTab(url)) return;
    e.preventDefault();
  };
  win.addEventListener("click", onClick);
  win.addEventListener("auxclick", onClick);
  // Its iframes, on every load (a frame that navigates is a new document).
  const onLoad = (e: Event) => {
    const el = e.target as { tagName?: string; contentWindow?: Window | null } | null;
    if (!el || el.tagName !== "IFRAME") return;
    const inner = reachableFrameWindow({ contentWindow: el.contentWindow ?? null });
    if (inner) installNewTabClicksIn(inner);
  };
  try {
    win.document.addEventListener("load", onLoad, true);
    // …and the ones that finished loading before this ran.
    win.document.querySelectorAll("iframe").forEach((f) => {
      const inner = reachableFrameWindow(f);
      if (inner && inner.document.readyState === "complete") installNewTabClicksIn(inner);
    });
  } catch {
    /* a document mid-teardown */
  }
  return true;
}

/** This document, when its window is a workspace's (main.tsx, once). */
export function installWorkspaceNewTabClicks(): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (!topWorkspaceHost()) return;
  installNewTabClicksIn(window);
}
