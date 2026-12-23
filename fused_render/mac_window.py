"""The app's windows on macOS — native NSWindows hosting the shell, not browser tabs.

Before this module the packaged app was a menu-bar process that pushed every
surface into the default browser: the home page, a Finder-opened file, a Dock
click, a deep link. Now each opens (or focuses) a window of this app: an
`NSWindow` whose content view is a `WKWebView` pointed at the one in-process
server. Any number of windows, all on that one server, sharing one
`WKWebsiteDataStore` (the shell's localStorage is one set across windows, and
`storage` events keep them in step the way browser tabs were) and one
`WKProcessPool`.

ONE SHELL WINDOW, MORE ON DEMAND. The home window runs the shell SPA; its
sidebar and in-page links navigate inside it, exactly as in a browser tab. A
second window comes from what would have been a second tab: `target=_blank`,
`window.open`, ⌘-click / middle-click on an app link, a Finder open, a deep
link, the launcher.

ONLY THE NATIVE DOORS SPAWN APP WINDOWS. An app click inside the shell — a
card, the app page's Open — navigates the window it happened in to the
app's entry page in the explorer view (appEntry.ts `openApp`). The launcher's pick and the menu-bar Dock's app tile
focus-or-open the app's OWN window (`focus_or_open_app`), which runs its
entry page as a chrome-free embed (`window_policy.app_window_path`) under its
own saved size and place. The title bar's Edit button (⌘⇧E) switches the SAME window to the explorer
view of what it runs (`window_policy.edit_target`).

What the browser used to do for a page, the delegates here do instead
(`window_policy.py` holds the decisions; this module enacts them):

- `target=_blank`, `window.open`, ⌘-click / middle-click on an app link →
  a NEW WINDOW — or, from a workspace host (tabs mode, SPEC §56 WS-52), a
  TAB of that window for an in-app page (`window_policy.new_window_route` /
  `popup_route`); the menu-bar Dock, Finder and the File menu
  open theirs as a tab of the front host window too (`open_page`).
- an external http(s) link → the DEFAULT BROWSER, never a window of ours.
- `<a download>`, `Content-Disposition: attachment`, un-showable MIME types →
  saved into ~/Downloads under a unique name, numbered the way Chrome
  numbers a repeat download (`name (1).ext`, `name (2).ext`, …).
- `alert()` / `confirm()` / `prompt()` → NSAlert; `<input type=file>` →
  NSOpenPanel; camera/mic and geolocation requests from the app's own
  origin → granted (the system TCC prompt still gates the hardware);
  `requestFullscreen` enabled; `requestPointerLock` granted;
  `window.close()` closes the window; `window.print()` → the print panel
  for the FRAME that called it (an app inside the shell's iframe prints its
  own document, with its `@media print` rules, not the shell around it).
- the right-click menu is WebKit's, curated (`window_policy.context_menu_item`):
  "Open … in New Window" says "in Browser" when that is where the URL goes
  and vanishes for a `blob:`/`data:` URL that goes nowhere; "Download Image"
  and friends save like any other download instead of silently dropping.

A window's IDENTITY — the app folder or file it shows, what focus-or-open
and the launcher's running dot key on — is read LIVE from the web view's
URL (KVO on ``URL``), never cached from a navigation: the shell is an SPA,
and its `pushState` navigations never pass through the policy delegate.

A main menu is installed too (rumps never builds one): without an Edit menu
a WKWebView has no ⌘C/⌘V/⌘X/⌘Z/⌘A, and there would be no ⌘W/⌘N/⌘R/⌘P/⌘M.

THE ENGINE IS A PER-WINDOW CHOICE. With the ``chromium_windows_enabled``
preference on (the default) and the engine the app ships on disk
(`fused_render.chromium`), a NEW window's content view is an
`FRChromiumView` (Chromium via CEF, `chromium/mac.py`) instead of a
`WKWebView`; everything around it — this NSWindow, the menu, the Dock, the
titlebar buttons, focus-or-open, saved frames — is the same code. A window
keeps the engine it was born with; `_Window.engine` says which.

macOS-only. `app.py` imports this lazily inside `main()` and falls back to
`webbrowser.open` if construction fails — the app is never left without a
surface. Every method must run on the main thread; `app.py` hops with
`PyObjCTools.AppHelper.callAfter`.

Ported from Render App (fused-render-lite `mainwindow.py`); web
notifications and the `.fused`-file identity did not come along, and Edit
opens this app's own explorer instead of handing off to another app.
"""
from __future__ import annotations

import logging
import os
import subprocess
import urllib.parse
import webbrowser

import objc
from AppKit import (
    NSAlert,
    NSAlertFirstButtonReturn,
    NSApp,
    NSApplicationActivationPolicyRegular,
    NSBackingStoreBuffered,
    NSAppearance,
    NSAppearanceNameAqua,
    NSAppearanceNameDarkAqua,
    NSBezelStyleRecessed,
    NSButton,
    NSColor,
    NSControlSizeLarge,
    NSFontWeightMedium,
    NSImage,
    NSImageSymbolConfiguration,
    NSImageSymbolScaleLarge,
    NSLayoutAttributeLeading,
    NSLayoutAttributeTrailing,
    NSTitlebarAccessoryViewController,
    NSView,
    NSDistributedNotificationCenter,
    NSDownloadsDirectory,
    NSEventModifierFlagCommand,
    NSEventTypeKeyDown,
    NSMakePoint,
    NSMakeRect,
    NSMakeSize,
    NSMenu,
    NSMenuItem,
    NSModalResponseOK,
    NSObject,
    NSOpenPanel,
    NSPrintInfo,
    NSSearchPathForDirectoriesInDomains,
    NSTextField,
    NSURL,
    NSUserDomainMask,
    NSWindow,
    NSWindowStyleMaskClosable,
    NSWindowStyleMaskMiniaturizable,
    NSWindowStyleMaskResizable,
    NSWindowStyleMaskTitled,
    NSWorkspace,
)
from Foundation import NSKeyValueObservingOptionNew, NSThread, NSURLRequest
from WebKit import (
    WKNavigationActionPolicyAllow,
    WKNavigationActionPolicyCancel,
    WKNavigationActionPolicyDownload,
    WKNavigationResponsePolicyAllow,
    WKNavigationResponsePolicyDownload,
    WKPermissionDecisionDeny,
    WKPermissionDecisionGrant,
    WKPermissionDecisionPrompt,
    WKProcessPool,
    WKWebsiteDataStore,
    WKWebView,
    WKWebViewConfiguration,
)

from fused_render import __version__, _flavor, window_policy
from fused_render._view_url_codec import app_page_path, view_url_path
from fused_render.logs import log_dir

logger = logging.getLogger(__name__)

APP_NAME = _flavor.display_name()  # "Fused Render"
DEFAULT_SIZE = (1280, 840)
MIN_SIZE = (560, 360)
# Rides on WebKit's own UA so a page can tell "inside the app" from "a browser".
# router.ts (IS_NATIVE_WINDOW) and lan.py sniff this literal.
USER_AGENT_MARKER = f"FusedRender/{__version__}"

# The titlebar paints the app's `--bg` token (frontend/src/styles/tokens.css),
# so the window chrome and the page read as one surface. Keep in step with it.
MIN_TITLEBAR_BUTTON_W = 22  # pt; chevrons and other slim symbols pad out to this
TITLEBAR_BG = {"dark": (0x13, 0x14, 0x17), "light": (0xFF, 0xFF, 0xFF)}
# In a workspace host (tabs mode) the band under the titlebar is the tab strip,
# not the page: `--ws-strip-bg` (frontend/src/styles/workspace.css) = black
# mixed over `--bg` by this much, so the titlebar and the strip read as one.
TITLEBAR_STRIP_BLACK = {"dark": 0.55, "light": 0.07}
# Name of the WKScriptMessageHandler the shell posts its theme preference to.
THEME_HANDLER_NAME = "fusedTheme"
THEME_PREFS = ("system", "light", "dark")


def _titlebar_color(dark: bool, strip: bool = False):
    mode = "dark" if dark else "light"
    keep = 1.0 - TITLEBAR_STRIP_BLACK[mode] if strip else 1.0
    r, g, b = (v * keep for v in TITLEBAR_BG[mode])
    return NSColor.colorWithSRGBRed_green_blue_alpha_(r / 255, g / 255, b / 255, 1.0)


def _dynamic_titlebar_color(strip: bool = False):
    """A colour that re-resolves per the window's effective appearance, so an
    OS flip under the System preference needs no callback from us. ``strip``:
    the tab strip's colour (a workspace host) instead of the page's."""
    def provider(appearance):
        name = appearance.bestMatchFromAppearancesWithNames_(
            [NSAppearanceNameAqua, NSAppearanceNameDarkAqua])
        return _titlebar_color(name == NSAppearanceNameDarkAqua, strip)
    return NSColor.colorWithName_dynamicProvider_(None, provider)


def appearance_for_pref(pref: str):
    """NSAppearance forcing the in-app preference; None = follow the OS."""
    if pref == "dark":
        return NSAppearance.appearanceNamed_(NSAppearanceNameDarkAqua)
    if pref == "light":
        return NSAppearance.appearanceNamed_(NSAppearanceNameAqua)
    return None


class _ThemeBridge(NSObject):
    """WKScriptMessageHandler for ``window.webkit.messageHandlers.fusedTheme``.
    One per configuration (shared by every window); it finds the window from
    the message's web view. Plain NSObject for the same reason as
    `_WebDelegate` (no protocols=[...])."""

    def initWithManager_(self, manager):
        self = objc.super(_ThemeBridge, self).init()
        if self is None:
            return None
        self._manager = manager
        return self

    def userContentController_didReceiveScriptMessage_(self, _controller, message):
        try:
            if not message.frameInfo().isMainFrame():
                return  # embeds/iframes never drive the window chrome
            manager = self._manager
            if manager is None:
                return
            webview = message.webView()
            win = next((w for w in manager._windows if w.webview is webview), None)
            # The same bridge object also hears the page's workspace role
            # (tabs mode, `window_policy.workspace_message`).
            if str(message.name()) == window_policy.WORKSPACE_HANDLER_NAME:
                if win is not None:
                    manager.workspace_message(win, message.body())
                return
            pref = str(message.body())
            if pref in THEME_PREFS and win is not None:
                win.set_theme_pref(pref)
        except Exception:  # noqa: BLE001 — a bad message must not hurt the app
            logger.debug("theme message failed", exc_info=True)


_SHIFT = 1 << 17
_CTRL = 1 << 18
_ALT = 1 << 19


def _nsurl(url: str):
    return NSURL.URLWithString_(url)


def _is_bots_path(path: str) -> bool:
    """``path`` (no trailing slash) is anywhere on the Bots page: ``/bots`` or a
    sub-path (frontend apps/bots/routes.ts ``isBotsPath``)."""
    return path == "/bots" or path.startswith("/bots/")


def _host_has_bots_tab(url: str) -> bool:
    """``url`` is a workspace host's (tabs mode, frontend shell/workspace) and
    its strip holds a Bots tab: a ``_tabs`` item on the Bots page. Each item is
    ``encodeURIComponent(path+query)``, the comma-separated list's separators
    raw — so the list is split before anything is decoded. ``.`` is the active
    tab, the host's own path; ``!`` marks an active item named outright."""
    query = urllib.parse.urlsplit(url).query
    for seg in query.split("&"):
        if not seg.startswith("_tabs="):
            continue
        for item in seg[len("_tabs="):].split(","):
            item = urllib.parse.unquote(item[1:] if item.startswith("!") else item)
            path = urllib.parse.urlsplit(item).path.rstrip("/")
            if path and _is_bots_path(path):
                return True
    return False


def _open_external(url: str) -> None:
    """Hand a URL to the default browser via LaunchServices."""
    if not NSWorkspace.sharedWorkspace().openURL_(_nsurl(url)):
        logger.warning("NSWorkspace refused %s; falling back to webbrowser", url)
        webbrowser.open(url)


def _downloads_dir() -> str:
    found = NSSearchPathForDirectoriesInDomains(NSDownloadsDirectory, NSUserDomainMask, True)
    return str(found[0]) if found else os.path.expanduser("~/Downloads")


def _hit_test_urls(element) -> dict | None:
    """The image / link / media URLs under a right-click, from the private
    `_WKContextMenuElementInfo.hitTestResult` (`_WKHitTestResult`). None when
    WebKit offers no hit test — the caller then leaves the menu alone."""
    if element is None or not element.respondsToSelector_(b"hitTestResult"):
        return None
    hit = element.hitTestResult()
    if hit is None:
        return None
    out = {}
    for key, sel in (("image_url", b"absoluteImageURL"),
                     ("link_url", b"absoluteLinkURL"),
                     ("media_url", b"absoluteMediaURL")):
        if not hit.respondsToSelector_(sel):
            return None
        url = getattr(hit, sel.decode())()
        out[key] = str(url.absoluteString()) if url is not None else None
    return out


# ---- private WKUIDelegate selectors ------------------------------------------
#
# Pointer lock and geolocation have no public WKUIDelegate method on macOS:
# WebKit asks through `WKUIDelegatePrivate` selectors (leading underscore),
# and a host that lacks them gets a silent deny. PyObjC ships no block
# metadata for private selectors, so without the registrations below the
# completion blocks would arrive as ``cannot call block without a signature``
# — the same failure the class docstring describes for `protocols=`. Shapes
# copied from WebKit/_metadata.py (requestMediaCapturePermissionForOrigin…);
# argument indices count self and _cmd, so the web view is 2. Block param
# types from WKUIDelegatePrivate.h: ``void (^)(BOOL)`` for pointer lock
# (PyObjC spells BOOL ``Z``), ``void (^)(WKPermissionDecision)`` (NSInteger,
# ``q``) for geolocation. Registered on NSObject like PyObjC's own entries,
# which is where the plain-NSObject-subclass delegate picks them up.

_SEL_POINTER_LOCK_REQUEST = b"_webViewDidRequestPointerLock:completionHandler:"
_SEL_POINTER_LOCK_LOST = b"_webViewDidLosePointerLock:"
_SEL_GEOLOCATION = (b"_webView:requestGeolocationPermissionForOrigin:"
                    b"initiatedByFrame:decisionHandler:")
_SEL_DID_CLOSE = b"webViewDidClose:"
# The right-click menu (WKUIDelegatePrivate): WebKit proposes its default
# NSMenu and takes back the one to show. Context-menu downloads ("Download
# Image", "Download Linked File") never pass the public didBecomeDownload
# hooks; WKNavigationDelegatePrivate hands them over through the second
# selector, and a WKDownload nobody adopts has no delegate to pick a
# destination, so it silently goes nowhere.
_SEL_CONTEXT_MENU = (b"_webView:getContextMenuFromProposedMenu:forElement:"
                     b"userInfo:completionHandler:")
_SEL_CONTEXT_MENU_DOWNLOAD = b"_webView:contextMenuDidCreateDownload:"
# `window.print()` (WKUIDelegatePrivate): no public macOS hook exists, so a
# host without this selector makes it a silent no-op. WebKit prefers the
# newer `_webView:printFrame:pdfFirstPageSize:completionHandler:` when the
# delegate answers it and falls back to this one, whose completion WebKit
# runs itself — no block, so no metadata to register.
_SEL_PRINT_FRAME = b"_webView:printFrame:"

objc.registerMetaDataForSelector(
    b"NSObject",
    _SEL_POINTER_LOCK_REQUEST,
    {
        "required": False,
        "retval": {"type": b"v"},
        "arguments": {
            2: {"type": b"@"},
            3: {
                "callable": {
                    "retval": {"type": b"v"},
                    "arguments": {0: {"type": b"^v"}, 1: {"type": b"Z"}},
                },
                "type": b"@?",
            },
        },
    },
)
objc.registerMetaDataForSelector(
    b"NSObject",
    _SEL_GEOLOCATION,
    {
        "required": False,
        "retval": {"type": b"v"},
        "arguments": {
            2: {"type": b"@"},
            3: {"type": b"@"},
            4: {"type": b"@"},
            5: {
                "callable": {
                    "retval": {"type": b"v"},
                    "arguments": {0: {"type": b"^v"}, 1: {"type": b"q"}},
                },
                "type": b"@?",
            },
        },
    },
)
objc.registerMetaDataForSelector(
    b"NSObject",
    _SEL_CONTEXT_MENU,
    {
        "required": False,
        "retval": {"type": b"v"},
        "arguments": {
            2: {"type": b"@"},
            3: {"type": b"@"},
            4: {"type": b"@"},
            5: {"type": b"@"},
            6: {
                "callable": {
                    "retval": {"type": b"v"},
                    "arguments": {0: {"type": b"^v"}, 1: {"type": b"@"}},
                },
                "type": b"@?",
            },
        },
    },
)


def _private(selector: bytes, signature: bytes):
    """Decorator: bind a method to an underscore-prefixed Objective-C
    selector verbatim. PyObjC's name mangling (``_`` ↔ ``:``) would turn
    ``_webViewDidLosePointerLock_`` into ``:webViewDidLosePointerLock:``."""
    def wrap(fn):
        return objc.selector(fn, selector=selector, signature=signature)
    return wrap


class _WebDelegate(NSObject):
    """One per window: navigation + UI + download delegate of its web view,
    and the window's own delegate (close → forget the window). WebKit keeps
    only a WEAK reference to delegates, so `_Window` holds this strongly.

    Deliberately NOT declared with ``protocols=[WKNavigationDelegate, …]``:
    on PyObjC 12 that declaration makes the completion-handler blocks arrive
    WITHOUT a signature (``cannot call block without a signature`` on the
    first navigation), while a plain NSObject subclass picks up the block
    metadata PyObjC registers for these selectors on NSObject. Measured in
    Render App on its first launch, not guessed."""

    def initWithManager_window_(self, manager, window):
        self = objc.super(_WebDelegate, self).init()
        if self is None:
            return None
        self._manager = manager
        self._window = window  # the _Window record, not the NSWindow
        self._downloads = []   # strong refs: a WKDownload's delegate is weak too
        self._download_dests = {}  # id(WKDownload) -> its reserved destination
        self._crash_reloaded = False  # one automatic reload per window, ever
        return self

    # ---- navigation policy -------------------------------------------------

    def webView_decidePolicyForNavigationAction_decisionHandler_(
            self, webview, action, decision):
        request = action.request()
        url = str(request.URL().absoluteString()) if request and request.URL() else None
        target = action.targetFrame()
        source = action.sourceFrame()
        is_main = bool(target.isMainFrame()) if target is not None else \
            (source is None or bool(source.isMainFrame()))
        flags = int(action.modifierFlags())
        verdict = window_policy.navigation_action(
            url, self._manager.port,
            is_main_frame=is_main,
            has_target_frame=target is not None,
            wants_download=bool(action.shouldPerformDownload()),
            new_window_modifier=bool(flags & NSEventModifierFlagCommand)
            or int(action.buttonNumber()) == 2,
        )
        logger.debug("navigation %s -> %s", url, verdict)
        if verdict == "allow":
            decision(WKNavigationActionPolicyAllow)
        elif verdict == "download":
            decision(WKNavigationActionPolicyDownload)
        elif verdict == "new_window":
            self._manager.open_from(url, self._window)
            decision(WKNavigationActionPolicyCancel)
        else:  # open_external
            _open_external(url)
            decision(WKNavigationActionPolicyCancel)

    def webView_decidePolicyForNavigationResponse_decisionHandler_(
            self, webview, nav_response, decision):
        response = nav_response.response()
        disposition = None
        if response.respondsToSelector_(b"allHeaderFields"):
            for key in response.allHeaderFields():
                if str(key).lower() == "content-disposition":
                    disposition = str(response.allHeaderFields()[key])
                    break
        verdict = window_policy.response_action(
            is_main_frame=bool(nav_response.isForMainFrame()),
            can_show_mime=bool(nav_response.canShowMIMEType()),
            content_disposition=disposition,
        )
        decision(WKNavigationResponsePolicyDownload if verdict == "download"
                 else WKNavigationResponsePolicyAllow)

    def webView_didFailProvisionalNavigation_withError_(self, webview, nav, error):
        # -999 is "cancelled": every navigation turned into a new window, a
        # browser hand-off or a download reports as one. Not a failure.
        # Anything else leaves the window BLANK at its URL (WebKit paints no
        # error page; the window background is the theme colour), so the log
        # line names the code and the URL — the one trace a black window
        # leaves. Recovery is the user's ⌘R: an automatic retry was tried
        # (#1625) and grew into a navigation state machine for one observed
        # relaunch race; not worth the surface.
        if error is not None and int(error.code()) != -999:
            failing = None
            try:
                failing = (error.userInfo() or {}).get("NSErrorFailingURLStringKey")
            except Exception:  # noqa: BLE001 — diagnostics only
                failing = None
            logger.warning("navigation failed (%s): %s%s", error.code(),
                           error.localizedDescription(), f" — {failing}" if failing else "")

    def webViewWebContentProcessDidTerminate_(self, webview):
        """WebKit's content process died under this window — memory pressure,
        a renderer crash — and WebKit's own response is to show NOTHING: the
        view is empty at the same URL until somebody reloads it. Apple's
        documented handling is a reload; done ONCE per window, so a page that
        kills its renderer on every load does not loop. After that it is the
        user's ⌘R, and the log says so."""
        window = self._window
        label = (window.key or "home") if window is not None else "?"
        if self._crash_reloaded:
            logger.warning("web content process terminated under window %s again; "
                           "not reloading automatically", label)
            return
        # `reload()` reloads the CURRENT history item, and a renderer that
        # died before its first page committed has none — the call would
        # start nothing and the one reload would be spent on it. That case
        # loads the window's URL afresh instead. (A main-frame POST cannot be
        # what was in flight: no page had committed to submit one from.)
        has_item = False
        try:
            has_item = webview.backForwardList().currentItem() is not None
        except Exception:  # noqa: BLE001 — diagnostics only
            has_item = False
        url = None if has_item else (window.current_url() if window is not None else None)
        if not has_item and not url:
            logger.warning("web content process terminated under window %s before any "
                           "page committed, and no URL to load; leaving it", label)
            return
        self._crash_reloaded = True
        logger.warning("web content process terminated under window %s; %s once",
                       label, "reloading" if has_item else f"loading {url}")
        if has_item:
            webview.reload()
        else:
            webview.loadRequest_(NSURLRequest.requestWithURL_(_nsurl(url)))

    # ---- downloads (WKDownloadDelegate) ------------------------------------

    def webView_navigationAction_didBecomeDownload_(self, webview, action, download):
        self._adopt_download(download)

    def webView_navigationResponse_didBecomeDownload_(self, webview, response, download):
        self._adopt_download(download)

    @_private(_SEL_CONTEXT_MENU_DOWNLOAD, b"v@:@@")
    def webView_contextMenuDidCreateDownload_(self, webview, download):
        # Right-click → Download Image / Download Linked File / Download
        # Media. Same WKDownload as a link's; same ~/Downloads destination.
        self._adopt_download(download)

    def _adopt_download(self, download) -> None:
        self._downloads.append(download)
        download.setDelegate_(self)

    def download_decideDestinationUsingResponse_suggestedFilename_completionHandler_(
            self, download, response, suggested, completion):
        dest = window_policy.download_destination(_downloads_dir(), str(suggested or ""))
        logger.info("download -> %s", dest)
        self._download_dests[id(download)] = dest
        completion(NSURL.fileURLWithPath_(dest))

    def _forget_download(self, download) -> None:
        self._downloads = [d for d in self._downloads if d is not download]
        window_policy.release_download_destination(
            self._download_dests.pop(id(download), None))

    def downloadDidFinish_(self, download):
        self._forget_download(download)
        # Bounce the Downloads stack in the Dock, the way Safari does.
        NSDistributedNotificationCenter.defaultCenter().postNotificationName_object_(
            "com.apple.DownloadFileFinished", None)

    def download_didFailWithError_resumeData_(self, download, error, resume_data):
        self._forget_download(download)
        logger.warning("download failed: %s", error.localizedDescription() if error else "?")

    # ---- popups, dialogs, pickers, permissions (WKUIDelegate) --------------

    def webView_createWebViewWithConfiguration_forNavigationAction_windowFeatures_(
            self, webview, configuration, action, features):
        # `window.open(url)`: the policy delegate has not seen this URL yet.
        request = action.request()
        url = str(request.URL().absoluteString()) if request and request.URL() else None
        window = self._window
        sized = False
        try:
            sized = features is not None and (features.width() is not None
                                              or features.height() is not None)
        except Exception:  # noqa: BLE001 — no features read as a page-style open
            sized = False
        route = window_policy.popup_route(
            url, self._manager.port,
            in_host=window is not None and window.workspace_host, sized=sized)
        if route == "tab" and self._manager.send_to_host(window, url):
            # Tabs mode: a page-style open (`target=_blank`, "Open Link in
            # New Tab", an unsized `window.open`) is a tab of this window;
            # the opener's `window.open` gets null, as with `noopener`.
            return None
        if route in ("tab", "popup"):
            # A real popup, like a browser's: built on the configuration
            # WebKit handed us (same process as the opener), so the opener
            # gets a live handle back — `popup.postMessage`, `popup.close()`,
            # `window.opener` all work, instead of `window.open` → null.
            return self._manager.open_popup(url, configuration).webview
        if route == "external":
            _open_external(url)
        # None: we made no view for it; the opener's `window.open` gets null.
        return None

    def webView_runJavaScriptAlertPanelWithMessage_initiatedByFrame_completionHandler_(
            self, webview, message, frame, completion):
        alert = NSAlert.alloc().init()
        alert.setMessageText_(str(message))
        alert.addButtonWithTitle_("OK")
        alert.runModal()
        completion()

    def webView_runJavaScriptConfirmPanelWithMessage_initiatedByFrame_completionHandler_(
            self, webview, message, frame, completion):
        alert = NSAlert.alloc().init()
        alert.setMessageText_(str(message))
        alert.addButtonWithTitle_("OK")
        alert.addButtonWithTitle_("Cancel")
        completion(alert.runModal() == NSAlertFirstButtonReturn)

    def webView_runJavaScriptTextInputPanelWithPrompt_defaultText_initiatedByFrame_completionHandler_(
            self, webview, prompt, default_text, frame, completion):
        alert = NSAlert.alloc().init()
        alert.setMessageText_(str(prompt))
        alert.addButtonWithTitle_("OK")
        alert.addButtonWithTitle_("Cancel")
        field = NSTextField.alloc().initWithFrame_(NSMakeRect(0, 0, 300, 24))
        field.setStringValue_(str(default_text or ""))
        alert.setAccessoryView_(field)
        alert.window().setInitialFirstResponder_(field)
        if alert.runModal() == NSAlertFirstButtonReturn:
            completion(field.stringValue())
        else:
            completion(None)

    def webView_runOpenPanelWithParameters_initiatedByFrame_completionHandler_(
            self, webview, parameters, frame, completion):
        panel = NSOpenPanel.openPanel()
        panel.setCanChooseFiles_(True)
        panel.setCanChooseDirectories_(bool(parameters.allowsDirectories()))
        panel.setAllowsMultipleSelection_(bool(parameters.allowsMultipleSelection()))
        # NSModalResponseOK (1), not NSAlertFirstButtonReturn (1000): panels
        # and alerts answer on different scales.
        if panel.runModal() == NSModalResponseOK:
            completion(list(panel.URLs()))
        else:
            completion(None)

    def webView_requestMediaCapturePermissionForOrigin_initiatedByFrame_type_decisionHandler_(
            self, webview, origin, frame, capture_type, decision):
        # Our own page asked (an app using the webcam or mic): grant — the
        # system TCC prompt still gates the hardware (the bundle's
        # NSCamera/NSMicrophoneUsageDescription strings). A third-party
        # iframe inside an app gets WebKit's own prompt.
        own = self._own_origin(origin)
        decision(WKPermissionDecisionGrant if own else WKPermissionDecisionPrompt)

    def _own_origin(self, origin) -> bool:
        manager = self._manager
        if manager is None or origin is None:
            return False
        return window_policy.is_own_origin(
            str(origin.host() or ""), origin.port(), manager.port)

    # ---- private WKUIDelegate: pointer lock, geolocation ---------------------

    @_private(_SEL_GEOLOCATION, b"v@:@@@@?")
    def webView_requestGeolocationPermissionForOrigin_initiatedByFrame_decisionHandler_(
            self, webview, origin, frame, decision):
        # First of two gates: WebKit asks us, then CoreLocation asks the OS
        # (TCC; the bundle's NSLocationWhenInUseUsageDescription). A page of
        # ours is granted here like camera/mic; anything else is denied — a
        # browser would have shown its own prompt, which WebKit does not
        # offer for geolocation.
        own = self._own_origin(origin)
        logger.info("geolocation request from %s:%s -> %s",
                    origin.host() if origin else "?", origin.port() if origin else "?",
                    "grant" if own else "deny")
        decision(WKPermissionDecisionGrant if own else WKPermissionDecisionDeny)

    @_private(_SEL_POINTER_LOCK_REQUEST, b"v@:@@?")
    def webViewDidRequestPointerLock_completionHandler_(self, webview, completion):
        # `canvas.requestPointerLock()`. Needs a user gesture on the page
        # already; the browser granted it silently too.
        logger.debug("pointer lock requested: granted")
        completion(True)

    @_private(_SEL_POINTER_LOCK_LOST, b"v@:@")
    def webViewDidLosePointerLock_(self, webview):
        # Esc / focus loss. WebKit restores the cursor itself; nothing to do
        # but keep the selector present so the callback has a home.
        logger.debug("pointer lock lost")

    # ---- private WKUIDelegate: the right-click menu --------------------------

    @_private(_SEL_CONTEXT_MENU, b"v@:@@@@@?")
    def webView_getContextMenuFromProposedMenu_forElement_userInfo_completionHandler_(
            self, webview, menu, element, user_info, completion):
        # `element` is a _WKContextMenuElementInfo; its hit test carries the
        # image / link / media URL the item would act on. Without one (an
        # older WebKit) the menu is left exactly as proposed — never curate
        # blind, a wrongly dropped item is worse than a mislabelled one.
        # Whatever happens, the completion runs: a raise here would leave
        # the right-click with NO menu at all, worse than an uncurated one.
        try:
            self._curate_context_menu(menu, element)
        except Exception:  # noqa: BLE001 — private API, shapes may shift
            logger.exception("context menu curation failed; showing WebKit's")
        completion(menu)

    def _curate_context_menu(self, menu, element) -> None:
        urls = _hit_test_urls(element)
        if urls is None or menu is None:
            return
        items = list(menu.itemArray())
        # The identifiers are WebKit-source knowledge (the SDK ships no
        # WKMenuItemIdentifiersPrivate.h): log what actually arrived so a
        # miss is a one-line fix read off Show Logs, not a guess.
        logger.debug("context menu %s: %s", urls,
                     [(str(i.identifier() or ""), str(i.title())) for i in items])
        in_host = self._window is not None and self._window.workspace_host
        for item in items:
            ident = item.identifier()
            verdict, title = window_policy.context_menu_item(
                str(ident) if ident else None, self._manager.port, in_host=in_host, **urls)
            if verdict == "drop":
                menu.removeItem_(item)
            elif verdict == "retitle":
                item.setTitle_(title)

    # ---- private WKUIDelegate: window.print() -------------------------------

    @_private(_SEL_PRINT_FRAME, b"v@:@@")
    def webView_printFrame_(self, webview, frame):
        # `frame` is the _WKFrameHandle of the document that called
        # `window.print()`. Our windows show the shell with the app in a
        # same-origin iframe, so printing the main frame would put the
        # shell's chrome on paper with the app clipped inside its box.
        # Save as PDF is the print panel's own PDF menu — the invoice app's
        # "Download PDF" is exactly this call.
        win = self._window
        if win is None or win.ns is None:
            return
        _run_print_panel(win, frame)

    # ---- window.close() (WKUIDelegate) -------------------------------------

    def webViewDidClose_(self, webview):
        # The page closed itself (a popup we opened for its `window.open`,
        # done with its job). Same path as ⌘W, one run-loop turn later: not
        # tearing the web view down from inside its own delegate callback.
        window = self._window
        if window is None:
            return
        logger.info("page asked to close its window (%s)", window.key or "home")
        from PyObjCTools import AppHelper

        AppHelper.callAfter(window.close)

    # ---- window title and identity follow the page (KVO) -------------------

    def observeValueForKeyPath_ofObject_change_context_(self, key, obj, change, ctx):
        follow_page(self._manager, self._window, key, obj)

    # ---- NSWindowDelegate --------------------------------------------------

    def windowWillClose_(self, notification):
        self._manager._forget(self._window)

    def windowDidBecomeKey_(self, notification):
        self._manager._touch(self._window)

    # A window's size and place are in the session (SPEC §56 WS-57): a move
    # or a resize saves it (debounced by the listener, like an address). The
    # frame is noted now, not at the save: a window that goes full screen
    # before the save keeps the normal frame it had just before.
    def windowDidMove_(self, notification):
        frame_moved(self._manager, self._window)

    def windowDidResize_(self, notification):
        frame_moved(self._manager, self._window)


def frame_moved(manager, window) -> None:
    """A window moved or resized (either engine's delegate): its frame is
    noted now (`_frame_of` keeps the last normal one) and the session saved,
    debounced."""
    if window is not None:
        _frame_of(window)
    changed = getattr(manager, "session_changed", None)
    if changed is not None:
        changed()


def follow_page(manager, window, key: str, view) -> None:
    """The KVO body: the window's title and identity follow its page, and
    its Back/Forward buttons its history (either engine's view exposes
    `title`, `URL`, `canGoBack` and `canGoForward` under KVO)."""
    if window is None or manager is None:
        return
    if key == "title":
        window.set_title(str(view.title() or ""))
    elif key == "URL":
        u = view.URL()
        current = str(u.absoluteString()) if u is not None else None
        was_embed = window.view == "embed"
        window.key = window_policy.window_key_of(current)
        window.view = window_policy.window_view_of(current)
        if (window.view == "embed") != was_embed and not window._popup:
            # The window crossed between shell and an app's run window —
            # ⌘⇧H Home / the title bar's Edit out of an app window, say: it takes the frame of
            # what it shows now and lets go of the old one, so neither
            # side's saved frame is the other's to move. Edit hands
            # before loading, so it is already a no-op here. A popup
            # never holds a saved frame (`_place`).
            manager.hand_frame(
                window, window_policy.frame_autosave_name(window.key, window.view))
        window.sync_edit_button()
        window.sync_nav_buttons()
        # The session file follows every window's address (SPEC §56 WS-57):
        # a host's URL is its whole strip. Debounced by the listener.
        changed = getattr(manager, "session_changed", None)
        if changed is not None:
            changed()
    elif key in ("canGoBack", "canGoForward"):
        window.sync_nav_buttons()


for _sel in (_SEL_POINTER_LOCK_REQUEST, _SEL_POINTER_LOCK_LOST, _SEL_GEOLOCATION,
             _SEL_DID_CLOSE):
    if not _WebDelegate.instancesRespondToSelector_(_sel):
        # A mangled selector name would leave the feature silently denied
        # again; say so where the log will show it.
        logger.error("_WebDelegate does not respond to %s", _sel.decode())


class _Window:
    """One open window: the NSWindow, its web view (a WKWebView, or an
    FRChromiumView when ``engine`` is ``"chromium"``), and the strong
    delegate."""

    def __init__(self, manager: "WindowManager", url: str, configuration,
                 load: bool = True, html: str | None = None,
                 engine: str = "webkit"):
        self.manager = manager
        self.engine = engine
        # What the window shows NOW (an app folder or a file path, or None):
        # kept current by the URL observer. Plain Python attribute, so the
        # server thread may read it without touching WebKit.
        self.key: str | None = window_policy.window_key_of(url)
        # HOW it shows ``key`` (app page / explorer view / embed): an app's
        # run window and an explorer window on it share a key and differ only here.
        self.view: str | None = window_policy.window_view_of(url)
        # The saved frame's owner is fixed at creation: `key` follows in-window
        # navigation, but a window must never jump or resize because the page
        # inside it navigated. The frame belongs to the window as opened.
        self.frame_name: str | None = None
        # The autosave name this window was PLACED under, owner or not (only
        # one window per name gets ``frame_name``), so siblings can find it.
        self.place_name: str | None = None
        self._popup = not load
        # Is this window's top document a workspace host (tabs mode)? What
        # its page last said (`WindowManager.workspace_message`); False until
        # it says so, so a window still booting gets the old new-window
        # behaviour. Plain attribute: the server thread may read it.
        self.workspace_host = False
        # …and whether its page has said at all: a window still booting may
        # yet be a host, and counts as its session's window meanwhile when its
        # URL could be a host's (`WindowManager.host_snapshot`).
        self.role_known = False
        # The address it was opened on (its URL may read None while it boots)
        # and the pages a launch queued for it as tabs until its page says it
        # is a host (`WindowManager.open_page_when_ready`).
        self.opened_url = url
        self.queued_tabs: list[str] = []
        # The web views of this window's browser tabs (SPEC §58,
        # `browser_views.BrowserViews`): built by the host document's first
        # message, never for a WebKit window or a popup. Main thread only.
        self.browser = None
        style = (NSWindowStyleMaskTitled | NSWindowStyleMaskClosable
                 | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable)
        w, h = DEFAULT_SIZE
        self.ns = NSWindow.alloc().initWithContentRect_styleMask_backing_defer_(
            NSMakeRect(0, 0, w, h), style, NSBackingStoreBuffered, False)
        # AppKit must not release the window on close while Python still
        # holds it (⌘W on a second window would crash). We own the lifetime:
        # `teardown` drops every reference so it deallocs right after close.
        self.ns.setReleasedWhenClosed_(False)
        self.ns.setMinSize_(NSMakeSize(*MIN_SIZE))
        self.ns.setTitle_(APP_NAME)
        self.ns.setTabbingMode_(2)  # NSWindowTabbingModeDisallowed: windows, not tabs
        # Titlebar = the page's `--bg`. Transparent titlebar over a dynamic
        # window background (no full-size content view: the web view stays
        # below it). Appearance follows the OS until the page reports its
        # preference (`set_theme_pref`), so a fresh window never flashes grey.
        self.ns.setTitlebarAppearsTransparent_(True)
        self.ns.setBackgroundColor_(_dynamic_titlebar_color())

        if engine == "chromium":
            from fused_render.chromium import mac as chromium_mac

            self.webview = chromium_mac.make_view(NSMakeRect(0, 0, w, h))
            self.delegate = chromium_mac.make_delegate(manager, self)
            self.webview.setDelegate_(self.delegate)
        else:
            self.webview = WKWebView.alloc().initWithFrame_configuration_(
                NSMakeRect(0, 0, w, h), configuration)
            self.delegate = _WebDelegate.alloc().initWithManager_window_(manager, self)
            self.webview.setNavigationDelegate_(self.delegate)
            self.webview.setUIDelegate_(self.delegate)
        # WKWebView paints opaque white until the page's first frame; let the
        # theme-matched window background show through instead (no white flash).
        try:
            self.webview.setValue_forKey_(False, "drawsBackground")
        except Exception:
            logger.debug("drawsBackground not settable", exc_info=True)
        self.webview.setAllowsBackForwardNavigationGestures_(True)
        self.ns.setContentView_(self.webview)

        for path in ("title", "URL", "canGoBack", "canGoForward"):
            self.webview.addObserver_forKeyPath_options_context_(
                self.delegate, path, NSKeyValueObservingOptionNew, None)
        self.ns.setDelegate_(self.delegate)
        self._add_titlebar_buttons()

        self._place(self.key, self.view)
        # A popup the engine asked us to create (`window.open`) loads itself
        # once we hand the view back; loading here too would race it.
        if load:
            if html is not None:
                # A placeholder shown until the caller `load`s the real page
                # (a relaunch's successor opens windows before its server is
                # up). The base URL is the real one, so the web view's URL --
                # and with it `key`/`view` and the snapshot -- stay the page
                # this window stands for.
                self.webview.loadHTMLString_baseURL_(html, _nsurl(url))
            else:
                self.webview.loadRequest_(NSURLRequest.requestWithURL_(_nsurl(url)))

    def set_workspace_host(self, on: bool) -> None:
        """Mark this window a workspace host (tabs mode) or not; the titlebar
        takes the tab strip's colour while it is one. Main thread only."""
        self.workspace_host = on
        self.role_known = True
        if self.ns is not None:
            self.ns.setBackgroundColor_(_dynamic_titlebar_color(strip=on))

    def set_theme_pref(self, pref: str) -> None:
        """Apply the shell's light/dark/system preference to the window
        appearance (nil = follow the OS). Main thread only."""
        if self.ns is not None:
            self.ns.setAppearance_(appearance_for_pref(pref))

    def _add_titlebar_buttons(self) -> None:
        """Back / Forward at the left end of the title bar (right after the
        traffic lights), then "Edit" / "Open in Browser" right after them in
        the same row — Edit leftmost of that pair. Titlebar accessories keep the standard
        titled window (title stays centred, traffic lights untouched) — no
        toolbar row, no full-size-content-view mask. Same actions as the
        ⌘[ / ⌘] / ⌘⇧E / ⌘⇧L menu items; Home stays a menu item (⌘⇧H) with
        no titlebar button. Back/Forward follow the page's history
        (`sync_nav_buttons`); Edit means something only while the window
        runs an app (`sync_edit_button`)."""
        # ONE ROW AT THE LEFT (owner, 2026-11-08: "move the folder and Safari
        # icons from the top right to the top left, beside the back and forward
        # chevrons, in the same row"): the window's right edge is the Claude
        # rail's now, whose doors stand at its top.
        nav = self._titlebar_group((  # left to right
            ("chevron.left", "Back", "Back (⌘[)", b"goBack:"),
            ("chevron.right", "Forward", "Forward (⌘])", b"goForward:"),
        ), NSLayoutAttributeLeading, symbol_pt=10)
        self.back_button, self.forward_button = nav
        tools = self._titlebar_group((  # left to right, after the chevrons
            # Folder, not a pencil: the native twin of MenuIcons.folder — the
            # glyph "Open in Explorer" wears in the sidebar/app-card menus,
            # since Edit opens that same explorer view.
            ("folder", "Edit", "Edit (⌘⇧E)", b"editApp:"),
            ("safari", "Open in Browser", "Open in Browser (⌘⇧L)", b"openInBrowser:"),
        ), NSLayoutAttributeLeading)
        self.edit_button = tools[0]
        self.sync_nav_buttons()
        self.sync_edit_button()

    def _titlebar_group(self, specs, attribute, symbol_pt: float | None = None) -> list:
        """One titlebar accessory holding ``specs`` as borderless symbol
        buttons, pinned to the ``attribute`` (leading/trailing) end. Returns
        the buttons in spec order. ``symbol_pt`` pins the glyph's point size
        (the chevrons at the control's default size dwarf the traffic
        lights); None leaves the control-size default."""
        buttons = []
        for symbol, desc, tip, action in specs:
            image = NSImage.imageWithSystemSymbolName_accessibilityDescription_(symbol, desc)
            if symbol_pt is not None:
                conf = NSImageSymbolConfiguration.configurationWithPointSize_weight_(
                    symbol_pt, NSFontWeightMedium)
            else:
                # The large control size DRAWS the symbol at large scale, but
                # sizeToFit measures the default-scale image (safari: 15pt
                # tall vs ~20pt drawn) -- the frame then clips the glyph's
                # top and bottom. Bake the scale into the image so the frame
                # fits what is drawn.
                conf = NSImageSymbolConfiguration.configurationWithScale_(NSImageSymbolScaleLarge)
            image = image.imageWithSymbolConfiguration_(conf)
            button = NSButton.buttonWithImage_target_action_(
                image, self.manager._menu_target, action)
            button.setBezelStyle_(NSBezelStyleRecessed)
            button.setBordered_(False)
            button.setToolTip_(tip)
            button.setControlSize_(NSControlSizeLarge)
            button.sizeToFit()
            # A narrow glyph (the chevrons fit in 10pt) is a mean click
            # target; every button gets at least a square-ish hit box.
            size = button.frame().size
            button.setFrameSize_(NSMakeSize(max(size.width, MIN_TITLEBAR_BUTTON_W), size.height))
            buttons.append(button)
        gap = 6   # between buttons
        pad = 10  # breathing room from the window edge / traffic lights
        bh = max(b.frame().size.height for b in buttons)
        # Title-bar height; the accessory is bottom-aligned, so a holder this
        # tall with the buttons centred lines them up with the title text.
        bar = self.ns.frame().size.height - self.ns.contentLayoutRect().size.height
        hh = max(bh, bar)
        total = sum(b.frame().size.width for b in buttons) + gap * (len(buttons) - 1)
        holder = NSView.alloc().initWithFrame_(NSMakeRect(0, 0, total + pad, hh))
        # The pad sits on the side facing the window chrome: after the
        # traffic lights for a leading group, before the edge for a trailing one.
        x = float(pad) if attribute == NSLayoutAttributeLeading else 0.0
        for b in buttons:
            b.setFrameOrigin_(NSMakePoint(x, round((hh - b.frame().size.height) / 2)))
            holder.addSubview_(b)
            x += b.frame().size.width + gap

        vc = NSTitlebarAccessoryViewController.alloc().init()
        vc.setView_(holder)
        vc.setLayoutAttribute_(attribute)
        self.ns.addTitlebarAccessoryViewController_(vc)
        return buttons

    def edit_path(self) -> str | None:
        """The explorer URL path Edit opens for this window, or None."""
        return window_policy.edit_target(self.view, self.key)

    def sync_nav_buttons(self) -> None:
        """Back / Forward follow the page's history (`canGoBack` /
        `canGoForward` KVO on either engine's view)."""
        back = getattr(self, "back_button", None)
        if back is None or self.webview is None:
            return
        # A browser tab on screen (SPEC §58): Back / Forward walk that web
        # page's history first, then the window's own (`_MenuTarget.goBack_`).
        web = self.shown_web_view()
        back.setEnabled_(bool(self.webview.canGoBack())
                         or (web is not None and bool(web.canGoBack())))
        self.forward_button.setEnabled_(bool(self.webview.canGoForward())
                                        or (web is not None and bool(web.canGoForward())))

    def zoom_page(self, step: int, dry: bool = False) -> bool:
        """View → Zoom In / Zoom Out (SPEC §58 BT-12): a step of the zoom of
        the browser tab's web page that has the keyboard; True when it
        zoomed (``dry``: would). False with no such page."""
        browser = self.browser
        if browser is None:
            return False
        try:
            return bool(browser.zoom_keyboard_view(step, dry))
        except Exception:  # noqa: BLE001 — the window's chrome never dies of a tab
            logger.debug("browser zoom failed", exc_info=True)
            return False

    def shown_web_view(self):
        """The web view of the browser tab on screen (SPEC §58), or None:
        what Reload, Back, Forward, Print, Copy URL and Open in Browser act
        on while one is shown."""
        browser = self.browser
        if browser is None:
            return None
        try:
            return browser.active()
        except Exception:  # noqa: BLE001 — the window's chrome never dies of a tab
            logger.debug("browser view lookup failed", exc_info=True)
            return None

    def sync_edit_button(self) -> None:
        """Edit follows the page (URL KVO): enabled while the window runs an
        app (an embed or an app page), off on Home and in the explorer."""
        button = getattr(self, "edit_button", None)
        if button is not None:
            button.setEnabled_(self.view in ("embed", "app") and bool(self.key))

    def _place(self, key: str | None, view: str | None = None) -> None:
        """Size and position the new window.

        Every app (and Home) has its own saved frame — the size and place
        the user last left a window of it — so reopening an app puts it
        back exactly there. A second window of the same app cascades from
        the NEWEST open window of that app instead of stacking on it, so a
        third and fourth keep stepping rather than landing on the second
        (the newest sibling is the most recently USED one, since `_touch`
        reorders, so the window then steps past any sibling it would land
        exactly on), and only the first
        owns the saved frame (AppKit gives an autosave name to one window
        at a time). Nothing saved yet: centre if it is the only window,
        else cascade from the front one. Popups (`window.open`) cascade and
        are never saved — they would otherwise overwrite Home's frame.
        """
        name = None if self._popup else window_policy.frame_autosave_name(key, view)
        self.place_name = name
        owner = self.manager.frame_owner(name) if name else None
        if owner is not None:
            self._cascade_from(self.manager.newest_placed(name) or owner)
            self._step_off_siblings(name)
            return
        if name and self.ns.setFrameUsingName_(name):
            pass  # AppKit keeps a restored frame on a visible screen
        else:
            front = self.manager.front()
            if front is None:
                self.ns.center()
            else:
                self._cascade_from(front)
        if name:
            if self.ns.setFrameAutosaveName_(name):
                self.frame_name = name
            else:
                logger.warning("frame autosave name in use: %s", name)

    def _cascade_from(self, other: "_Window") -> None:
        # Same size as ``other``, top-left stepped down-right from it.
        # `cascadeTopLeftFromPoint:` PLACES the window at the point and
        # returns the point for the NEXT window: place ourselves on
        # ``other``, then step from there. Both calls are on ``self`` —
        # ``other`` is never moved, not even to constrain it on screen.
        frame = other.ns.frame()
        self.ns.setFrame_display_(frame, False)
        top_left = NSMakePoint(frame.origin.x, frame.origin.y + frame.size.height)
        self.ns.cascadeTopLeftFromPoint_(self.ns.cascadeTopLeftFromPoint_(top_left))

    def _step_off_siblings(self, name: str) -> None:
        # Step one cascade further while another window of ``name`` shares
        # this top-left. Same two-call idiom as `_cascade_from`: the first
        # call places us at the point, the second at the next one.
        for _ in range(len(self.manager._windows) + 1):
            f = self.ns.frame()
            x, top = f.origin.x, f.origin.y + f.size.height
            if not self.manager.placed_at(name, x, top, self):
                return
            nxt = self.ns.cascadeTopLeftFromPoint_(NSMakePoint(x, top))
            self.ns.cascadeTopLeftFromPoint_(nxt)
            g = self.ns.frame()
            if (g.origin.x, g.origin.y + g.size.height) == (x, top):
                return  # pinned at a screen edge; avoid spinning

    def save_frame(self) -> None:
        """Persist the frame now. Autosave writes on move/resize; a window
        the user never touched (cascaded, then closed) needs this so it too
        reopens where it was."""
        if self.frame_name and self.ns is not None:
            try:
                self.ns.saveFrameUsingName_(self.frame_name)
            except Exception:  # noqa: BLE001 — a lost frame is not worth a crash
                logger.debug("saveFrameUsingName failed", exc_info=True)

    def set_title(self, title: str) -> None:
        self.ns.setTitle_(title or APP_NAME)

    def show(self) -> None:
        if self.ns.isMiniaturized():  # a Dock click restores a minimized window
            self.ns.deminiaturize_(None)
        self.ns.makeKeyAndOrderFront_(None)
        NSApp.activateIgnoringOtherApps_(True)

    def current_url(self) -> str | None:
        if self.webview is None:
            return None
        u = self.webview.URL()
        return str(u.absoluteString()) if u is not None else None

    def page_url(self) -> str | None:
        """The address of what the reader is looking at: the shown browser
        tab's web page (SPEC §58), else the window's own URL."""
        web = self.shown_web_view()
        if web is not None:
            u = web.URL()
            if u is not None:
                return str(u.absoluteString())
            # Starting: it has not said where it is yet. The address asked of
            # it, never the shell's own `/browser?url=…`.
            try:
                asked = self.browser.active_url()
            except Exception:  # noqa: BLE001 — the window's chrome never dies of a tab
                asked = None
            if asked:
                return asked
        return self.current_url()

    def load(self, url: str) -> None:
        if self.webview is not None:
            self.webview.loadRequest_(NSURLRequest.requestWithURL_(_nsurl(url)))

    def teardown(self) -> None:
        """Destroy the page, the web view and the window — for real.

        Closing an NSWindow only orders it out: with ``releasedWhenClosed``
        off it keeps retaining its content view, and a WKWebView that is
        merely hidden keeps running its page (a playing `<audio>` carried on
        after ⌘W). A browser tab close unloads the document; this does the
        same, in two steps:

        Now (synchronous, safe inside ``windowWillClose_``): drop the
        delegates and the KVO observers, so WebKit never calls back into a
        half-dead delegate, then stop any load and navigate to
        ``about:blank`` so the document unloads (``pagehide``/``unload``
        fire, media and timers stop).

        Next runloop turn (``_destroy``, via ``AppHelper.callAfter``): pull
        the web view and titlebar accessories out of the window, break the
        Python cycle ``_Window → _WebDelegate → _Window`` and drop every
        reference, so refcounting deallocs the WKWebView — which closes its
        WebKit page — and the NSWindow. Deferred because we are called from
        inside ``-[NSWindow close]``; releasing the window under AppKit's
        feet is the crash the ``releasedWhenClosed`` comment records.

        Idempotent: a second call is a no-op."""
        webview, ns, delegate = self.webview, self.ns, self.delegate
        if webview is None or getattr(self, "_torn", False):
            return
        self._torn = True
        self.save_frame()
        if self.browser is not None:
            # Each is a Chromium browser of its own: closed explicitly, or
            # its page would run on after the window (SPEC §58).
            try:
                self.browser.close_all()
            except Exception:  # noqa: BLE001 — the window still closes
                logger.debug("closing browser views failed", exc_info=True)
            self.browser = None
        for path in ("title", "URL", "canGoBack", "canGoForward"):
            try:
                webview.removeObserver_forKeyPath_(delegate, path)
            except Exception:  # noqa: BLE001 — already removed; nothing to undo
                pass
        if self.engine == "chromium":
            webview.setDelegate_(None)
        else:
            webview.setNavigationDelegate_(None)
            webview.setUIDelegate_(None)
        ns.setDelegate_(None)
        try:
            webview.stopLoading()
            webview.loadRequest_(NSURLRequest.requestWithURL_(_nsurl("about:blank")))
        except Exception:  # noqa: BLE001 — the page is going away regardless
            logger.debug("about:blank unload failed", exc_info=True)
        from PyObjCTools import AppHelper

        AppHelper.callAfter(self._destroy)

    def _destroy(self) -> None:
        webview, ns, delegate = self.webview, self.ns, self.delegate
        if webview is None:
            return
        self.webview = self.ns = self.delegate = None
        if self.engine == "chromium":
            # CEF's browser is closed explicitly (its renderer process goes
            # with it); dropping the view alone would leave it running.
            try:
                webview.closeBrowser()
            except Exception:  # noqa: BLE001 — still break the cycle below
                logger.debug("closeBrowser failed", exc_info=True)
        try:
            for vc in list(ns.titlebarAccessoryViewControllers() or ()):
                vc.removeFromParentViewController()
            ns.setContentView_(NSView.alloc().initWithFrame_(NSMakeRect(0, 0, 0, 0)))
        except Exception:  # noqa: BLE001 — still break the cycle below
            logger.debug("detaching web view failed", exc_info=True)
        delegate._window = None
        delegate._manager = None
        delegate._downloads = []
        # A WKDownload still running is not cancelled here and may still be
        # writing its file, so its name stays reserved (one skipped number at
        # worst). The Chromium delegate has no such map.
        delegate._download_dests = {}
        logger.debug("window destroyed (%s)", self.key or "home")

    def close(self) -> None:
        """Close the window the way ⌘W does — through AppKit, so
        ``windowWillClose_`` runs ``_forget`` → ``teardown``."""
        if self.ns is not None:
            self.ns.close()


def _run_print_panel(win, frame) -> None:
    """Sheet the print panel on `win` for `frame` (a _WKFrameHandle) or, with
    none, for the main frame — File > Print. The per-frame operation is
    private WKWebView API (`_printOperationWithPrintInfo:forFrame:`); where
    it is missing, the main frame prints, which is what happened before."""
    if getattr(win, "engine", "webkit") == "chromium":
        # Chromium runs its own print flow (the system panel included) and
        # prints the frame that asked, so `frame` has nothing to add.
        win.webview.printPage()
        return
    info = NSPrintInfo.sharedPrintInfo()
    op = None
    if frame is not None:
        try:
            op = win.webview._printOperationWithPrintInfo_forFrame_(info, frame)
        except Exception:  # noqa: BLE001 — private API, may be gone
            logger.exception("per-frame print unavailable; printing the main frame")
    if op is None:
        op = win.webview.printOperationWithPrintInfo_(info)
    op.setShowsPrintPanel_(True)
    op.runOperationModalForWindow_delegate_didRunSelector_contextInfo_(
        win.ns, None, None, None)


_FULL_SCREEN_MASK = 1 << 14  # NSWindowStyleMaskFullScreen


def _frame_of(win) -> list | None:
    """``win``'s frame as ``[x, y, w, h]`` (screen points), None when gone.
    A full-screen window gives its last frame from before full screen (None
    if it never had one here): a screen-sized frame restored onto a normal
    window — and written into its page's autosave — would make it and every
    later window of that page screen-sized."""
    try:
        if int(win.ns.styleMask()) & _FULL_SCREEN_MASK:
            return getattr(win, "_last_frame", None)
        f = win.ns.frame()
        frame = [f.origin.x, f.origin.y, f.size.width, f.size.height]
    except Exception:  # noqa: BLE001 — a dead window has no frame
        return None
    try:
        win._last_frame = frame
    except Exception:  # noqa: BLE001 — a window that takes no attribute keeps none
        pass
    return frame


def _selector_name(sel) -> str:
    """A menu item's action as a plain string (PyObjC hands a SEL as bytes)."""
    if isinstance(sel, bytes):
        return sel.decode("ascii", "replace")
    return str(sel or "")


class _MenuTarget(NSObject):
    """Receiver of the main menu's app-specific items. The Edit menu's items
    target nil and reach the web view through the responder chain."""

    def initWithManager_(self, manager):
        self = objc.super(_MenuTarget, self).init()
        if self is None:
            return None
        self._m = manager
        return self

    def newWindow_(self, _s):
        # Also the Dock menu's item, where the app may be inactive. Always a
        # new window, tabs mode or not (D1580): a new tab is ⌘T, the host's
        # + menu (WS-44).
        NSApp.activateIgnoringOtherApps_(True)
        self._m.open(self._m.home_url)

    def openDocument_(self, _s):
        panel = NSOpenPanel.openPanel()
        panel.setCanChooseFiles_(True)
        panel.setCanChooseDirectories_(True)
        panel.setAllowsMultipleSelection_(True)
        panel.setTitle_(f"Open in {APP_NAME}")
        if panel.runModal() == NSModalResponseOK:
            for u in panel.URLs():
                # A tab of the front host window in tabs mode (`open_page`).
                self._m.open_page(self._m.url_for_path(str(u.path())))

    # A browser tab on screen (SPEC §58) is a page of its own inside the
    # window: Reload, Print, Copy URL and Open in Browser mean THAT page, and
    # Back / Forward walk its history before the window's.
    def reload_(self, _s):
        if (w := self._m.key()) is not None:
            (w.shown_web_view() or w.webview).reload()

    def goBack_(self, _s):
        if (w := self._m.key()) is not None:
            web = w.shown_web_view()
            if web is not None and web.canGoBack():
                web.goBack()
            else:
                w.webview.goBack()

    def goForward_(self, _s):
        if (w := self._m.key()) is not None:
            web = w.shown_web_view()
            if web is not None and web.canGoForward():
                web.goForward()
            else:
                w.webview.goForward()

    # View → Zoom In / Zoom Out (SPEC §58 BT-12): the web page's zoom, on the
    # browser tab whose page has the keyboard. Reached only by a press that
    # page let through (CEF hands an unused key equivalent to the main menu),
    # or a click in the menu.
    def zoomIn_(self, _s):
        if (w := self._m.key()) is not None:
            w.zoom_page(1)

    def zoomOut_(self, _s):
        if (w := self._m.key()) is not None:
            w.zoom_page(-1)

    def goHome_(self, _s):
        if (w := self._m.key()) is not None:
            w.load(self._m.home_url)
        else:
            self._m.open(self._m.home_url)

    def editApp_(self, _s):
        # The title-bar button targets this too, and a click on an inactive
        # window's button makes that window key first — so `front()` is the
        # window whose button was pressed.
        if (w := self._m.front()) is not None:
            self._m.edit(w)

    def showTasks_(self, _s):
        self._m.show_tasks()

    def showLauncher_(self, _s):
        launcher = self._m.show_launcher
        if launcher is not None:
            launcher()

    def openInBrowser_(self, _s):
        w = self._m.key()
        _open_external((w and w.page_url()) or self._m.home_url)

    def copyUrl_(self, _s):
        w = self._m.key()
        url = (w and w.page_url()) or self._m.home_url
        subprocess.run(["pbcopy"], input=url.encode(), check=False)

    def printDocument_(self, _s):
        if (w := self._m.key()) is None:
            return
        web = w.shown_web_view()
        if web is not None:
            web.printPage()
            return
        _run_print_panel(w, None)

    def showLogs_(self, _s):
        # The log FOLDER, not `-R` on this pid's file (SPEC §50): after a crash
        # and relaunch this pid's file is the new, nearly empty session; the
        # folder holds the crashed session's log, crash/, outages.jsonl and
        # resources.jsonl side by side. Same as app._open_logs.
        subprocess.run(["open", log_dir()], check=False)

    def saveDiagnostics_(self, _s):
        # Lazy: app.py is the entry module and imports this one; importing it
        # back at call time is safe (rumps is only imported inside app.main).
        # Off the main thread — `build_bundle` runs `log show` (SPEC §50).
        from fused_render.app import save_diagnostics_async

        save_diagnostics_async()

    def quitApp_(self, _s):
        self._m.quit()

    def closeTab_(self, sender):
        # ⌘W no document of the page took (an app's own page inside a tab has
        # the keyboard, or nothing has), or the item clicked. A held-down ⌘W
        # is one press: its repeats close nothing more.
        event = NSApp.currentEvent()
        if event is not None and event.type() == NSEventTypeKeyDown and event.isARepeat():
            return
        self._m.close_shown_tab(sender)

    # ---- recently closed (SPEC §56 WS-61) ------------------------------------

    def reopenClosedTab_(self, _s):
        # ⌘⇧T heard natively (a host page takes the key itself, in every one
        # of its documents, and the menu then never sees it) or the item
        # clicked: the front host reopens the newest entry, else a window.
        NSApp.activateIgnoringOtherApps_(True)
        self._m.reopen_closed_tab()

    def reopenClosedWindow_(self, _s):
        # Also the Dock menu's item, where the app may be inactive.
        NSApp.activateIgnoringOtherApps_(True)
        self._m.reopen_closed_window()

    @objc.typedSelector(b"Z@:@")
    def validateMenuItem_(self, item):
        # Greyed with nothing to reopen, Close Tab with no window to act on,
        # and Zoom In / Zoom Out with no web
        # page of a browser tab holding the keyboard (an app page's ⌘+ is
        # its own: chat zoom). Every other item of ours is enabled, as it
        # was with no validation at all.
        try:
            action = _selector_name(item.action())
            if action in ("zoomIn:", "zoomOut:"):
                w = self._m.key()
                return w is not None and w.zoom_page(1 if action == "zoomIn:" else -1, dry=True)
            if action == "closeTab:":
                return NSApp.keyWindow() is not None
            return self._m.can_reopen(action)
        except Exception:  # noqa: BLE001 — a menu must never fail to open
            return True


class WindowManager:
    """All open windows of this app, one server behind them.

    ``quit`` is `app.py`'s quit action, so ⌘Q from our menu funnels through
    the same ordered teardown as the popover's Quit (SPEC DM-9).
    """

    def __init__(self, port: int, quit, show_launcher=None) -> None:
        self.port = port
        self.home_url = f"http://127.0.0.1:{port}/"
        self.quit = quit
        # Set once the launcher exists (PR2); the View menu's item is a no-op
        # until then.
        self.show_launcher = show_launcher
        self._windows: list[_Window] = []
        # True while `close_all` tears every window down (quit, the windows
        # preference going off, the engine switch): those closes are the
        # app's, not the user's — no recently closed entry, no session save.
        self._closing_all = False
        # app.py's session saver (SPEC §56 WS-57): called on every window's
        # address change (``closed=False``) and on every window the user
        # closed (``closed=True``, ``closed_url`` its address when it was a
        # host). Main thread.
        self.on_session_change = None
        # The `native_windows_enabled` preference, applied live by app.py
        # (`set_enabled`). The manager itself is never torn down once built:
        # the main menu and the activation policy it installed stay, and
        # their items keep targeting it — so OFF is a mode of this object,
        # not its absence. Off, `open` (which every menu item, the Dock
        # reopen, the launcher and the popover funnel through) sends the URL
        # to the default browser instead of making a window.
        self.enabled = True

        # One data store and one process pool for every window: the shell's
        # localStorage is a single set, and `storage` events reach the other
        # windows exactly as they reached other tabs of one browser.
        self._pool = WKProcessPool.alloc().init()
        self._configuration = self._make_configuration()

        # A `.venv/bin/python -m fused_render.app` dev run is not a bundle,
        # and AppKit then defaults to a policy under which windows never take
        # focus. A regular app either way (the bundle already is, D34).
        NSApp.setActivationPolicy_(NSApplicationActivationPolicyRegular)
        self._menu_target = _MenuTarget.alloc().initWithManager_(self)
        NSApp.setMainMenu_(_build_main_menu(self._menu_target))

    def _make_configuration(self):
        config = WKWebViewConfiguration.alloc().init()
        config.setProcessPool_(self._pool)
        config.setWebsiteDataStore_(WKWebsiteDataStore.defaultDataStore())
        config.setApplicationNameForUserAgent_(USER_AGENT_MARKER)
        prefs = config.preferences()
        if prefs.respondsToSelector_(b"setElementFullscreenEnabled:"):
            prefs.setElementFullscreenEnabled_(True)
        # Right-click → Inspect Element: an app is somebody's HTML, and the
        # inspector is the debugging surface a browser tab used to give.
        try:
            prefs.setValue_forKey_(True, "developerExtrasEnabled")
        except Exception:  # noqa: BLE001 — a WebKit without the private key
            logger.debug("developerExtrasEnabled not settable", exc_info=True)
        # Autoplaying media did not need a click in a browser tab either.
        config.setMediaTypesRequiringUserActionForPlayback_(0)
        # The shell reports its theme preference so the titlebar can match it.
        self._theme_bridge = _ThemeBridge.alloc().initWithManager_(self)
        config.userContentController().addScriptMessageHandler_name_(
            self._theme_bridge, THEME_HANDLER_NAME)
        # …and whether it is a workspace host (tabs mode, SPEC §56 WS-52).
        config.userContentController().addScriptMessageHandler_name_(
            self._theme_bridge, window_policy.WORKSPACE_HANDLER_NAME)
        return config

    # ---- what app.py calls --------------------------------------------------

    def open(self, url: str, html: str | None = None) -> _Window | None:
        """Open ``url`` in a NEW window and bring it to the front — or, with
        native windows switched off, in the default browser (None).

        ``html`` shows that static page in the window instead of loading
        ``url``; the caller `load`s ``url`` itself when it is ready."""
        if not self.enabled:
            _open_external(url)
            return None
        engine = self.engine_for_new_window()
        try:
            win = _Window(self, url, self._configuration, html=html, engine=engine)
        except Exception:
            if engine == "webkit":
                raise
            # The option must never cost a window: a Chromium view or
            # delegate that fails to build gives this window to WebKit.
            logger.exception("chromium view failed to build; this window is WebKit")
            win = _Window(self, url, self._configuration, html=html, engine="webkit")
        self._windows.append(win)
        win.show()
        return win

    def engine_for_new_window(self) -> str:
        """``"chromium"`` or ``"webkit"`` for the NEXT window: the
        preference, read now (not at boot — flipping it changes the next
        window, never an open one), the engine's state on disk, and whether
        the framework loads into this process. Any doubt is WebKit."""
        from fused_render import chromium
        from fused_render.shell.prefs import chromium_windows_enabled

        try:
            enabled = chromium_windows_enabled()
            state = chromium.status()["state"] if enabled else chromium.MISSING
            loadable = False
            if enabled and state == chromium.READY:
                from fused_render.chromium import mac as chromium_mac

                loadable = chromium_mac.available()
            return chromium.engine_for_new_window(enabled, state, loadable)
        except Exception:  # noqa: BLE001 — a window is never lost to the option
            logger.exception("chromium engine check failed; using WebKit")
            return "webkit"

    def open_chromium_popup(self, url: str) -> _Window:
        """A window for a Chromium page's `window.open`: the view is made
        here, the engine attaches the popup browser to it and performs the
        load (see `_Window`)."""
        win = _Window(self, url, None, load=False, engine="chromium")
        self._windows.append(win)
        win.show()
        return win

    def windows_not_on(self, engine: str) -> int:
        """How many open windows were born on an engine other than
        ``engine`` (popups included: they go with their opener). Any thread:
        reads a copied list, no AppKit."""
        return sum(1 for w in list(self._windows) if w.engine != engine)

    def reopen_all(self) -> None:
        """The engine preference changed: close every window and open one
        Home window on the engine new windows get now. Main thread only."""
        if not self.enabled:
            return
        self.close_all()
        self.focus_or_open_home()

    def set_enabled(self, on: bool) -> None:
        """The preference flipped. Off closes every open window first, so
        nothing of ours stays on screen for a menu item to act on. Main
        thread only (`close_all` drives AppKit)."""
        self.enabled = bool(on)
        if not on:
            self.close_all()

    def open_popup(self, url: str, configuration) -> _Window:
        """A window for a page's `window.open`: WebKit supplies the
        configuration and performs the load itself (see `_Window`)."""
        win = _Window(self, url, configuration, load=False)
        self._windows.append(win)
        win.show()
        return win

    # ---- tabs mode: a new-window open as a tab of a host (SPEC §56 WS-52) ----

    def workspace_message(self, win: "_Window", body) -> None:
        """A message from ``win``'s top document on the workspace channel
        (`window_policy.workspace_message`): it is a host, or not — or a tab
        it was sent was not taken, and a window opens instead. Main thread."""
        verdict, url = window_policy.workspace_message(
            str(body) if body is not None else None, self.port)
        if verdict == "host":
            win.set_workspace_host(True)
            self._flush_queued_tabs(win)
        elif verdict == "page":
            win.set_workspace_host(False)
            self._flush_queued_tabs(win)
        elif verdict == "open":
            win.set_workspace_host(False)
            self._flush_queued_tabs(win)
            from PyObjCTools import AppHelper

            AppHelper.callAfter(self.open, url or self.home_url)
        elif verdict == "tab" and url:
            from PyObjCTools import AppHelper

            AppHelper.callAfter(self.leave_to, win, url)
        elif verdict == "window" and url:
            # A host reopening a closed window (WS-61): a new window, the
            # asking one left a host as it is.
            from PyObjCTools import AppHelper

            AppHelper.callAfter(self.open_reopened_window, url)
        elif verdict == "reopen":
            # A Reopen Closed Tab the host did not take: as a window.
            from PyObjCTools import AppHelper

            AppHelper.callAfter(self.reopen_closed_as_window)
        elif verdict == "close":
            # A Close Tab on Home alone (WS-6): the window's own Close. Not a
            # window whose page has not arrived yet, asked for a strip of tabs
            # (the script read the blank document's address).
            if window_policy.lists_tabs(self._host_url(win) or win.current_url()):
                return
            from PyObjCTools import AppHelper

            AppHelper.callAfter(self._perform_close, win)

    # ---- File → Close Tab, ⌘W (SPEC §56 WS-6) --------------------------------

    def close_shown_tab(self, sender=None) -> None:
        """File → Close Tab: the key window's shown tab when that window is a
        workspace host, or could be one still booting — its page decides, and
        hands a press with no tab to close back as ``close``
        (`window_policy.host_close_script`). Any other window (an app's own
        run window, a popup) closes, and a key window that is not ours (a
        panel, a sheet) gets the standard Close. Main thread."""
        win = self.key()
        if win is None:
            NSApp.sendAction_to_from_(b"performClose:", None, sender)
            return
        # A window that said it is a host is asked even when its address reads
        # as nothing (its page crashed): its tabs are not ours to close.
        if win.webview is None or not (win.workspace_host or self._host_url(win)):
            self._perform_close(win)
            return
        try:
            win.webview.evaluateJavaScript_completionHandler_(
                window_policy.host_close_script(), None)
        except Exception:  # noqa: BLE001 — never the whole window for one tab
            logger.exception("could not hand Close Tab to the workspace host")

    def _perform_close(self, win: "_Window") -> None:
        if win.ns is not None:
            win.ns.performClose_(None)

    # ---- browser tabs: web pages as tabs of a host (SPEC §58) -----------------

    def browser_message(self, win: "_Window", body) -> None:
        """A message from ``win``'s top document on the browser channel
        (`browser_policy.HANDLER_NAME`): its `BrowserViews` takes it, built
        on the first one. Chromium windows only (the handler exists in no
        other), and never a popup. Main thread."""
        if win.engine != "chromium" or win._popup or win.webview is None:
            return
        if win.browser is None:
            # Built by a workspace host's `hello` and by nothing else: a
            # window that never has browser tabs carries nothing of them (its
            # page's `bye` at boot is dropped here, unparsed by AppKit code),
            # and no other top document — an app's own page in its run
            # window — can turn them on.
            from fused_render import browser_policy

            msg = browser_policy.parse_message(body if isinstance(body, str) else None)
            if msg is None or msg["op"] != "hello" or not win.workspace_host:
                return
            from fused_render.browser_views import BrowserViews

            win.browser = BrowserViews(self, win)
        win.browser.message(body)

    def host_window(self, prefer: "_Window | None" = None) -> "_Window | None":
        """The window a tab goes to: ``prefer`` when it is a live host, else
        the key/front host window, else the most recently used one; None with
        no host window open (or the windows switched off)."""
        if not self.enabled:
            return None
        if prefer is not None:
            return prefer if prefer.ns is not None and prefer.workspace_host else None
        return self._pick([w for w in self._windows if w.ns is not None and w.workspace_host])

    def send_to_host(self, prefer: "_Window | None", url: str | None) -> bool:
        """Open ``url`` as a new tab of a host window — ``prefer``'s own
        when given (a window's own new-window open stays in that window),
        else the front host's — or, with None, that window's new tab menu
        (no native caller since D1580: ⌘N opens a window). Brings the
        window forward. False when there is no such host, or ``url`` is no
        in-app page (`window_policy.is_tab_page`): the caller
        does what it did before. Main thread."""
        if url is not None and not window_policy.is_tab_page(url, self.port):
            return False
        win = self.host_window(prefer)
        if win is None or win.webview is None:
            return False
        try:
            win.webview.evaluateJavaScript_completionHandler_(
                window_policy.host_open_script(url), None)
        except Exception:  # noqa: BLE001 — a window is never lost to the tab
            logger.exception("could not hand %s to the workspace host", url)
            return False
        win.show()
        return True

    def open_from(self, url: str, origin: "_Window | None") -> None:
        """A ``"new_window"`` verdict of ``origin``'s page: a tab of that
        window when it is a host (`window_policy.new_window_route`), else a
        new window. Main thread."""
        in_host = origin is not None and origin.workspace_host
        if window_policy.new_window_route(url, self.port, in_host=in_host) == "tab" \
                and self.send_to_host(origin, url):
            return
        self.open(url)

    def open_page(self, url: str) -> None:
        """A native door's page (Finder, File → Open…, a deep link, the
        menu-bar surfaces): a tab of the front host window in tabs mode,
        else a new window as before. Main thread."""
        if self.send_to_host(None, url):
            return
        self.open(url)

    def open_page_when_ready(self, url: str, wait_s: float = 20.0) -> None:
        """`open_page` for a door a LAUNCH queued while the session's windows
        it just restored may still be booting (SPEC §56 WS-57): a tab of the
        front host when one has said so; else, a restored window still
        booting whose address could be a host's holds it until its page says
        what it is (`workspace_message` hands it over: a tab there, or a new
        window if it is no host) — at most ``wait_s``, then a new window;
        else a new window, as before. Main thread."""
        if self.send_to_host(None, url):
            return
        booting = [w for w in self._windows
                   if w.ns is not None and not w.role_known and not getattr(w, "_popup", False)
                   and window_policy.could_be_host(w.current_url() or w.opened_url, self.port)]
        win = self._pick(booting)
        if win is None:
            self.open(url)
            return
        win.queued_tabs.append(url)
        from PyObjCTools import AppHelper

        def _late() -> None:
            if url in win.queued_tabs:
                win.queued_tabs.remove(url)
                # Quit, an engine switch or windows turned off since: no
                # window may pop up during that teardown.
                if win.ns is None or not self.enabled or self._closing_all:
                    return
                logger.info("restored window never said it is a host; %s opens in a window", url)
                self.open(url)

        AppHelper.callLater(wait_s, _late)

    def _flush_queued_tabs(self, win: "_Window") -> None:
        """``win``'s page said what it is: the tabs a launch queued for it
        go in as tabs (a host) or as new windows (no host). Main thread."""
        queued = list(getattr(win, "queued_tabs", None) or ())
        if not queued:
            return
        win.queued_tabs = []
        for url in queued:
            if not (win.workspace_host and self.send_to_host(win, url)):
                self.open(url)

    def open_restored(self, url: str, frame=None) -> "_Window | None":
        """A window the session restore reopens (SPEC §56 WS-57), put back at
        the size and place it had (``frame`` ``[x, y, w, h]``, clamped to a
        visible screen, `relaunch_windows.clamp_frame`); without one it is
        placed as any new window. Main thread."""
        win = self.open(url)
        if win is None or win.ns is None or frame is None:
            return win
        try:
            from AppKit import NSScreen

            from fused_render.relaunch_windows import clamp_frame

            screens = []
            for sc in NSScreen.screens() or []:
                v = sc.visibleFrame()
                screens.append([v.origin.x, v.origin.y, v.size.width, v.size.height])
            fit = clamp_frame(frame, screens)
            if fit is not None:
                win.ns.setFrame_display_(NSMakeRect(*fit), True)
        except Exception:  # noqa: BLE001 — a frame is never worth the window
            logger.debug("could not restore a window's frame", exc_info=True)
        return win

    def url_for_path(self, fs_path: str) -> str:
        """The shell URL a filesystem path opens at (`window_policy.shell_path_for`)."""
        from fused_render.window_policy import shell_path_for

        return f"http://127.0.0.1:{self.port}" + shell_path_for(fs_path)

    def open_path(self, fs_path: str) -> _Window:
        return self.open(self.url_for_path(fs_path))

    def dock_menu(self) -> NSMenu:
        """The custom items of the Dock icon's right-click menu (AppKit adds
        the window list, Hide and Quit itself): "New Window", the same
        action as File → New Window and the same target, and "Reopen Closed
        Window" (WS-61), File's own. Built once and kept
        — AppKit does not retain the menu the delegate returns."""
        if getattr(self, "_dock_menu", None) is None:
            menu = NSMenu.alloc().init()
            for title, action in (("New Window", b"newWindow:"),
                                  ("Reopen Closed Window", b"reopenClosedWindow:")):
                it = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(title, action, "")
                it.setTarget_(self._menu_target)
                menu.addItem_(it)
            self._dock_menu = menu
        return self._dock_menu

    def reopen(self) -> None:
        """A macOS Dock-icon click on the running app: `focus_or_open_home`.
        A new window is File → New Window."""
        self.focus_or_open_home()

    # ---- recently closed (SPEC §56 WS-61) ------------------------------------

    def can_reopen(self, action: str) -> bool:
        """Is the menu item with ``action`` enabled? The two Reopen items only
        while the recently closed list has something for them; every other
        item always."""
        if action not in ("reopenClosedTab:", "reopenClosedWindow:"):
            return True
        from fused_render.shell import recently_closed

        return recently_closed.has("window" if action == "reopenClosedWindow:" else None)

    def reopen_closed_tab(self) -> None:
        """File → Reopen Closed Tab: the front host window takes the newest
        entry (a tab back into its strip, a window as a new window — the page
        decides, `window_policy.host_reopen_script`); with no host window
        open, the newest entry opens as a window. Main thread."""
        win = self.host_window()
        if win is not None and win.webview is not None:
            try:
                win.webview.evaluateJavaScript_completionHandler_(
                    window_policy.host_reopen_script(), None)
                win.show()
                return
            except Exception:  # noqa: BLE001 — a reopen is never lost to the host
                logger.exception("could not hand the reopen to the workspace host")
        self.reopen_closed_as_window()

    def reopen_closed_window(self) -> None:
        """File → Reopen Closed Window / the Dock menu's: the newest closed
        WINDOW (tab entries stay) opens again on its strip. Main thread."""
        self.reopen_closed_as_window("window")

    def reopen_closed_as_window(self, kind: str | None = None) -> "_Window | None":
        """Take the newest entry (of ``kind``) off the recently closed list and
        open it as a NEW window: a window on its whole strip, a tab on its
        page (with no host to take it). None with nothing to reopen."""
        from fused_render.shell import recently_closed

        entry = recently_closed.pop(kind)
        if entry is None:
            return None
        path = entry.get("path") if entry.get("kind") == "window" else entry.get("url")
        if not isinstance(path, str) or not path.startswith("/"):
            return None
        try:
            return self.open(f"http://127.0.0.1:{self.port}{path}")
        except Exception:  # noqa: BLE001 — a reopen that fails keeps its entry
            logger.exception("could not reopen a closed %s", entry.get("kind"))
            recently_closed.push(entry)
            return None

    def open_reopened_window(self, url: str) -> "_Window | None":
        """Open the closed window a host just took off the recently closed
        list (WS-61). A window that fails to open goes back on the list, so
        the reopen can be tried again. Main thread."""
        try:
            return self.open(url)
        except Exception:  # noqa: BLE001 — a reopen that fails keeps its entry
            logger.exception("could not reopen a closed window")
            from fused_render.relaunch_windows import targets_from_urls
            from fused_render.shell import recently_closed

            for path in targets_from_urls([url], self.port):
                recently_closed.push_window(path)
            return None

    def session_changed(self, closed: bool = False, closed_url: str | None = None,
                        closed_frame=None) -> None:
        """A window's address changed, or a window the user closed went
        (``closed``, with its frame): app.py's session saver hears it (WS-57).
        Main thread."""
        listener = self.on_session_change
        if listener is None:
            return
        try:
            listener(closed=closed, closed_url=closed_url, closed_frame=closed_frame)
        except Exception:  # noqa: BLE001 — a save never breaks a window
            logger.exception("session save hook failed")

    def show_tasks(self) -> None:
        """Window → Tasks (⌥⇧T, D1720): a window already on the Tasks page comes to
        the front, else one opens. Main thread."""
        self.show_page("/tasks")

    def show_page(self, path: str, as_tab: bool = True) -> None:
        """A window already on this shell page comes to the front, else one
        opens on it. ``as_tab`` False (the launcher) skips the host tab.
        Main thread."""
        url = f"http://127.0.0.1:{self.port}{path}"
        # Tabs mode: the page by the host's open rules (its tab, else a new
        # one) in the front host window (SPEC §56 WS-52).
        if as_tab and self.send_to_host(None, url):
            return
        # A path with a query (a launcher task row's `/tasks?peek=<key>`) is
        # that page AS ASKED: a window on the same path showing something else
        # is not it.
        want = urllib.parse.urlsplit(path)
        for w in reversed(self._windows):
            current = urllib.parse.urlsplit(w.current_url() or "")
            if current.path == want.path and (not want.query or current.query == want.query):
                w.show()
                return
        self.open(url)

    def _pick(self, candidates: list["_Window"]) -> "_Window | None":
        """The key window among ``candidates``, else the front one, else the
        most recently used (``_windows`` is MRU, newest last)."""
        if not candidates:
            return None
        for w in reversed(candidates):
            if w is self.key() or w is self.front():
                return w
        return candidates[-1]

    def focus_or_open_home(self) -> None:
        """The app icon's one meaning, everywhere it is clicked — the macOS
        Dock icon (`reopen`), the menu-bar Dock's Home tile and utility menu,
        the launcher's Home row / <modifier>+0: any fused-render window
        already open comes forward (the key/front one, else the MRU —
        `_pick`) — Home, Apps, Tasks, Bots, the explorer, Preferences alike —
        else a Home window opens. An app's own run window (view "embed") is
        skipped — it is the app's window, not fused-render's — and so is a
        popup. Main thread."""
        win = self._pick([w for w in self._windows
                          if w.ns is not None and w.view != "embed" and not w._popup])
        if win is None:
            self.open(self.home_url)
        else:
            win.show()

    def open_settings_in_last_used(self, url: str) -> None:
        """Show ``url`` (a settings page) in the window last used (an app's
        run window and popups skipped) instead of a new one, in its settings
        modal (`window_policy.settings_open_script`, decided in the page). A
        new window only when none is open. Main thread."""
        win = self._pick([w for w in self._windows
                          if w.ns is not None and w.view != "embed" and not w._popup])
        if win is None or win.webview is None:
            self.open(url)
            return
        try:
            win.webview.evaluateJavaScript_completionHandler_(
                window_policy.settings_open_script(url), None)
        except Exception:  # noqa: BLE001 — the link is never lost to the page
            logger.exception("could not hand %s to the window", url)
            self.open(url)
            return
        win.show()

    def show_bot(self, bid: str, as_tab: bool = True) -> None:
        """The menu-bar Dock's bot tiles: select bot ``bid`` in a Bots-page
        window. An open one (the key/front one if several) is told in place
        through the page's ``fused:bots-open`` event (apps/bots/state/store.ts
        `onOpenEvent` → `openBot`: the full select — reply quote and toast
        cleared, the open call sent — exactly as a row click; it pushes
        ``/bots/<id>`` itself), no reload — else a new window opens on
        ``/bots/<id>`` (dock.bot_view_path), which the page reads at boot.

        The event is heard only while the store is mounted; the listener
        marks it handled with `preventDefault`. A page still loading, mid
        remount or torn down leaves it unhandled, and then the URL itself
        carries the bot: the path is rewritten (keeping `history.state`,
        which holds the shell's nav hints) and ``fused:urlchange`` fired, so
        the store reads it on mount or follows it (`syncFromUrl`) — never a
        raised window on the wrong chat.

        In tabs mode the window's top document is the workspace host, whose
        address is its shown tab's: it hears the event at boot (main.tsx)
        and opens its Bots tab on the bot, so the rewrite never runs there.
        A host holding a Bots tab it is not showing is picked too, when no
        window shows the Bots page. ``as_tab`` False (the launcher) skips
        both tab doors: a window showing the Bots page, else a new window.
        Main thread."""
        import json

        from fused_render import dock

        view = dock.bot_view_path(bid)
        bots = [w for w in self._windows if w.ns is not None
                and _is_bots_path(urllib.parse.urlsplit(w.current_url() or "").path.rstrip("/"))]
        # …else a tabs-mode window holding a Bots tab it is not showing
        # (`_host_has_bots_tab`): its top document is the workspace host,
        # which takes the event itself and shows that tab on the bot.
        if not bots and as_tab:
            bots = [w for w in self._windows if w.ns is not None
                    and _host_has_bots_tab(w.current_url() or "")]
        win = self._pick(bots)
        if win is None:
            # …else, in tabs mode, a host window opens its Bots tab on the
            # bot (SPEC §56 WS-52); else a window.
            if not (as_tab and self.send_to_host(None, f"http://127.0.0.1:{self.port}{view}")):
                self.open(f"http://127.0.0.1:{self.port}{view}")
            return
        win.webview.evaluateJavaScript_completionHandler_(
            "(function(){"
            " var handled = !window.dispatchEvent(new CustomEvent('fused:bots-open',"
            "   {detail: {id: %s}, cancelable: true}));"
            " if (!handled) {"
            "   history.replaceState(history.state, '', %s);"
            "   window.dispatchEvent(new Event('fused:urlchange'));"
            " }"
            "})();" % (json.dumps(bid), json.dumps(view)), None)
        win.show()

    def snapshot_urls(self) -> list[str]:
        """What every open window shows now, in ``_windows`` order (MRU, newest
        last — so reopening them in this order rebuilds the same stacking).
        Main thread only: it asks WebKit for each page's URL. app.py's
        relaunch records these (relaunch_windows.py) BEFORE `close_all`; the
        frames come back by themselves, each window's autosave name is its key."""
        urls = []
        for w in list(self._windows):
            try:
                u = w.current_url()
            except Exception:  # noqa: BLE001 — one dead window must not lose the rest
                continue
            if u:
                urls.append(u)
        return urls

    def host_snapshot_urls(self) -> list[str]:
        """`snapshot_urls`, workspace host windows only (tabs mode): the
        session app.py records as you go and at quit (SPEC §56 WS-57). An
        app's run window or a popup is not a tab strip to bring back. A
        window whose page has not said what it is yet (booting — a launch's
        restored windows) counts when its URL could be a host's
        (`window_policy.could_be_host`), so a save made while they boot never
        drops them. Main thread only."""
        return [u for u, _ in self.host_snapshot()]

    def host_snapshot(self) -> list[tuple[str, list | None]]:
        """`host_snapshot_urls` with each window's frame ``[x, y, w, h]`` (so
        the session restore puts it back at its size and place). Main thread."""
        out = []
        for w in list(self._windows):
            u = self._host_url(w)
            if u:
                out.append((u, _frame_of(w)))
        return out

    def _host_url(self, w) -> str | None:
        """``w``'s URL when it is a workspace host's — or, still booting, could
        be one (`window_policy.could_be_host`); None for anything else (a
        popup, a page, a dead window). Main thread."""
        if w.ns is None or getattr(w, "_popup", False):
            return None
        if not w.workspace_host and getattr(w, "role_known", True):
            return None
        try:
            u = w.current_url()
        except Exception:  # noqa: BLE001 — one dead window must not lose the rest
            return None
        if not u and not w.workspace_host:
            # Booting with no URL yet: the address it was opened at names it.
            u = getattr(w, "opened_url", None)
        if u and (w.workspace_host or window_policy.could_be_host(u, self.port)):
            return u
        return None

    def save_frames(self) -> None:
        """Persist every window's frame now. A relaunch leaves its windows up
        and ends in `os._exit`, so no `close` runs `teardown` -> `save_frame`;
        the successor places each window by that saved frame. Main thread."""
        for w in list(self._windows):
            w.save_frame()

    def has_windows(self) -> bool:
        return bool(self._windows)

    # ---- what the launcher asks (main thread unless noted) -----------------

    def open_keys(self) -> set[str]:
        """The app folders / files currently showing in a window. Safe from
        ANY thread: reads Python attributes and the disk, never WebKit."""
        keys = set()
        for w in list(self._windows):
            if w.key:
                keys.add(w.key)
                # An app's run window is keyed on its entry FILE (an embed);
                # the launcher's running dot keys on the app FOLDER.
                if w.view == "embed" and w.key.lower().endswith(".html"):
                    keys.add(os.path.dirname(w.key))
                # So is an explorer window on the app's entry page — where an
                # app folder opened by File → Open lands (`shell_path_for`,
                # D1595) — when that page is its folder's entry.
                elif w.view == "view" and (folder := window_policy.app_folder_of_entry(w.key)):
                    keys.add(folder)
        return keys

    def window_for(self, fs_path: str, view: str | None = None) -> _Window | None:
        """The most recently used window showing ``fs_path`` (in ``view``,
        when given), or None. ``_windows`` is kept in MRU order (see
        ``_touch``), newest last."""
        fs_path = os.path.abspath(fs_path)
        for w in reversed(self._windows):
            if w.key == fs_path and (view is None or w.view == view):
                return w
        return None

    def focus_or_open_url(self, url: str) -> _Window | None:
        """Dock semantics for a shell URL: the window already showing the same
        thing the same way (key AND view) comes to the front, else one opens.
        A keyless URL always opens fresh."""
        key = window_policy.window_key_of(url)
        if key:
            win = self.window_for(key, window_policy.window_view_of(url))
            if win is not None:
                win.show()
                return win
        return self.open(url)

    def focus_or_open_app(self, fs_path: str) -> _Window | None:
        """An app clicked in the shell or picked in the launcher: its OWN
        window, running its entry page as an embed
        (`window_policy.app_window_path`). Already open → to the front."""
        return self.focus_or_open_url(
            f"http://127.0.0.1:{self.port}" + window_policy.app_window_path(fs_path))

    def edit(self, win: _Window) -> _Window | None:
        """The Edit button (and ⌘⇧E). Tabs mode with a host window open: the
        explorer view of what ``win`` runs opens as a tab of the front host
        window (`send_to_host`), that window comes to the front and ``win``
        CLOSES: it was only a way to run the app, and the user is back in
        the window with their tabs (owner, 2026-12-06: "go back to main
        window and close the app window"; was: ``win`` stays, 2026-12-04).
        Otherwise ``win`` itself switches to that explorer view (owner's
        call — no second window). The URL observer then re-keys it as a
        ``view`` window, which disables Edit.

        The window also changes HANDS for its frame: the app's size and place
        are saved where they are, and the window takes the explorer's own
        saved frame (where the user last left the explorer on this file) —
        kept as it is if there is none yet — and autosaves under that name
        from here on, so resizing the explorer never moves the app."""
        path = win.edit_path()
        if path is None:
            return None
        url = f"http://127.0.0.1:{self.port}" + path
        if win.workspace_host:
            return self.leave_to(win, url)
        host = self.host_window()
        if host is None:
            return self.load_here(win, url)
        if self.send_to_host(host, url):
            win.close()  # through AppKit: ⌘W's path, its frame saved on the way out
            return host
        # The host would not take it: this window loads it, not a second try
        # at the host that would leave the app window open behind it.
        return self.load_here(win, url)

    def leave_to(self, win: _Window, url: str) -> _Window | None:
        """``win`` (an app's run window, a top-level embed) leaves for the
        page ``url``: a tab of the front host window when there is one
        (`send_to_host`), ``win`` left as it is; else ``win`` itself loads
        it, taking over the frame saved for that page (`hand_frame`). The
        Edit button and a top-level embed's own "Open in explorer" / "Open
        bot" (`window_policy.workspace_message` ``tab:``). Main thread."""
        if self.send_to_host(None, url):
            return self.host_window()
        return self.load_here(win, url)

    def load_here(self, win: _Window, url: str) -> _Window | None:
        """``win`` itself loads ``url``, taking over the frame saved for that
        page (`hand_frame`): `leave_to` with no host to take it. Main thread."""
        if win.ns is None or win.webview is None:
            return None
        key = window_policy.window_key_of(url)
        if key:  # a keyless page (/bots/<id>) keeps the frame it has
            self.hand_frame(win, window_policy.frame_autosave_name(
                key, window_policy.window_view_of(url)))
        win.load(url)
        return win

    def hand_frame(self, win: _Window, name: str | None) -> None:
        """``win`` now shows something else, so its frame changes hands: its
        size and place are saved under the name it holds, it lets that name
        go (resizing it from here on must not move what it showed before),
        and it takes ``name``'s saved frame and autosaves under it — unless
        another open window already owns ``name``, in which case it stays
        where it is and autosaves under nothing. Main thread."""
        if win.ns is None or not name or name == win.frame_name:
            return
        win.save_frame()
        win.ns.setFrameAutosaveName_("")
        win.frame_name = None
        if self.frame_owner(name) is not None:
            return
        win.ns.setFrameUsingName_(name)
        win.frame_name = name if win.ns.setFrameAutosaveName_(name) else None
        win.place_name = name

    def focus_or_open(self, fs_path: str) -> _Window:
        """Dock semantics: an app already open comes to the front (its most
        recently used window if several), otherwise it opens fresh."""
        win = self.window_for(fs_path)
        if win is not None:
            win.show()
            return win
        return self.open_path(fs_path)

    def front(self) -> _Window | None:
        return self.key() or (self._windows[-1] if self._windows else None)

    def frame_owner(self, name: str) -> _Window | None:
        """The open window that owns frame-autosave ``name`` (one per name),
        so a sibling window can cascade from it instead of stacking."""
        for w in self._windows:
            if w.frame_name == name and w.ns is not None:
                return w
        return None

    def newest_placed(self, name: str) -> _Window | None:
        """The most recently opened window placed under autosave ``name``
        (owner or sibling), so each new sibling steps from the last one
        rather than every sibling stacking one step off the owner."""
        for w in reversed(self._windows):
            if w.place_name == name and w.ns is not None:
                return w
        return None

    def placed_at(self, name: str, x: float, top: float, exclude: "_Window") -> bool:
        """Is another open window placed under ``name`` with its top-left at
        (``x``, ``top``) (within 1 pt)? Used to step a new sibling past the
        ones it would otherwise land exactly on."""
        for w in self._windows:
            if w is exclude or w.ns is None or w.place_name != name:
                continue
            f = w.ns.frame()
            if abs(f.origin.x - x) <= 1 and abs(f.origin.y + f.size.height - top) <= 1:
                return True
        return False

    def key(self) -> _Window | None:
        kw = NSApp.keyWindow()
        if kw is None:
            return None
        for w in self._windows:
            if w.ns is not None and w.ns.isEqual_(kw):
                return w
        return None

    def _touch(self, win: _Window) -> None:
        """A window became key: move it to the MRU end so ``window_for`` /
        ``front`` prefer the one the user last used, not the first opened."""
        if win in self._windows and self._windows[-1] is not win:
            self._windows.remove(win)
            self._windows.append(win)

    def _forget(self, win: _Window) -> None:
        """A window is going (``windowWillClose_``). One the USER closed — the
        red button, ⌘W on Home alone, File → Close Window; not `close_all`'s
        — that was a workspace host goes on the recently closed list as its
        whole strip (WS-60), and the session is saved at once (WS-57). Its
        address is read before `teardown` blanks the page."""
        known = win in self._windows
        if known:
            self._windows.remove(win)
        by_user = known and not self._closing_all and not getattr(win, "_popup", False)
        # A host's address — or a window still booting whose address could
        # be one (as the session counts it, `host_snapshot_urls`).
        closed_url = self._host_url(win) if by_user else None
        closed_frame = _frame_of(win) if closed_url else None
        win.teardown()
        if not by_user:
            return
        if closed_url:
            from fused_render.relaunch_windows import targets_from_urls
            from fused_render.shell import recently_closed

            for path in targets_from_urls([closed_url], self.port):
                recently_closed.push_window(path)
        self.session_changed(closed=True, closed_url=closed_url, closed_frame=closed_frame)

    def close_all(self) -> None:
        """Close and destroy every window (quit path). Main thread only —
        it drives AppKit. Each close runs the full ``teardown`` via the
        window delegate; anything already gone is torn down directly. These
        closes are the app's: nothing goes on the recently closed list."""
        if not NSThread.isMainThread():
            logger.warning("close_all called off the main thread; skipped")
            return
        self._closing_all = True
        try:
            for win in list(self._windows):
                try:
                    win.close()
                except Exception:  # noqa: BLE001 — still tear it down
                    logger.debug("close failed; tearing down directly", exc_info=True)
                self._forget(win)
            self._windows.clear()
        finally:
            self._closing_all = False

    def shutdown_engines(self) -> None:
        """Quit path, after `close_all`: stop the Chromium engine if it was
        ever started (CEF leaves helper processes behind otherwise). Not
        part of `close_all`: the preference going off closes windows but
        the engine stays, since CEF cannot start twice in one process."""
        import sys

        if "fused_render.chromium.mac" in sys.modules:
            from fused_render.chromium import mac as chromium_mac

            chromium_mac.shutdown()


def _hidden(item):
    """A menu item that never shows but keeps its key equivalent: a second
    key for a shown item (⌘= beside Zoom In's ⌘+). macOS 12 made hidden items
    deaf to their keys unless they say otherwise."""
    item.setHidden_(True)
    if item.respondsToSelector_(b"setAllowsKeyEquivalentWhenHidden:"):
        item.setAllowsKeyEquivalentWhenHidden_(True)
    return item


def _build_main_menu(target) -> NSMenu:
    def item(title, action, key="", mods=None, tgt=target):
        it = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(title, action, key)
        if mods is not None:
            it.setKeyEquivalentModifierMask_(mods)
        if tgt is not None:
            it.setTarget_(tgt)
        return it

    def submenu(title, items, main):
        menu = NSMenu.alloc().initWithTitle_(title)
        for it in items:
            menu.addItem_(it)
        holder = NSMenuItem.alloc().init()
        holder.setSubmenu_(menu)
        main.addItem_(holder)
        return menu

    CMD = NSEventModifierFlagCommand
    sep = NSMenuItem.separatorItem
    main = NSMenu.alloc().init()

    submenu(APP_NAME, [
        item(f"About {APP_NAME}", b"orderFrontStandardAboutPanel:", tgt=None),
        sep(),
        item(f"Hide {APP_NAME}", b"hide:", "h", tgt=None),
        item("Hide Others", b"hideOtherApplications:", "h", CMD | _ALT, tgt=None),
        item("Show All", b"unhideAllApplications:", tgt=None),
        sep(),
        item(f"Quit {APP_NAME}", b"quitApp:", "q"),
    ], main)

    submenu("File", [
        item("New Window", b"newWindow:", "n"),
        item("Open…", b"openDocument:", "o"),
        sep(),
        # ⌘⇧T, Chrome's key (Window → Tasks is ⌥⇧T): SPEC §56 WS-61, D1720.
        item("Reopen Closed Tab", b"reopenClosedTab:", "T", CMD | _SHIFT),
        item("Reopen Closed Window", b"reopenClosedWindow:"),
        sep(),
        # Chrome's pair: ⌘W is one tab (the window only when it has no tabs),
        # ⌘⇧W the window (SPEC §56 WS-6, D1820).
        item("Close Tab", b"closeTab:", "w"),
        item("Close Window", b"performClose:", "W", CMD | _SHIFT, tgt=None),
        sep(),
        item("Print…", b"printDocument:", "p"),
    ], main)

    # Standard selectors, nil target: the responder chain delivers them to
    # the web view, which is what gives a WKWebView its ⌘C/⌘V/⌘X/⌘Z/⌘A.
    submenu("Edit", [
        item("Undo", b"undo:", "z", tgt=None),
        item("Redo", b"redo:", "z", CMD | _SHIFT, tgt=None),
        sep(),
        item("Cut", b"cut:", "x", tgt=None),
        item("Copy", b"copy:", "c", tgt=None),
        item("Paste", b"paste:", "v", tgt=None),
        item("Delete", b"delete:", tgt=None),
        item("Select All", b"selectAll:", "a", tgt=None),
    ], main)

    submenu("View", [
        item("Reload Page", b"reload:", "r"),
        item("Back", b"goBack:", "["),
        item("Forward", b"goForward:", "]"),
        item("Home", b"goHome:", "H", CMD | _SHIFT),
        item("Edit App", b"editApp:", "E", CMD | _SHIFT),
        sep(),
        item("Search Apps…", b"showLauncher:"),
        sep(),
        item("Open in Browser", b"openInBrowser:", "L", CMD | _SHIFT),
        item("Copy URL", b"copyUrl:", "C", CMD | _SHIFT),
        sep(),
        item("Zoom In", b"zoomIn:", "+"),
        _hidden(item("Zoom In", b"zoomIn:", "=")),
        item("Zoom Out", b"zoomOut:", "-"),
        sep(),
        item("Enter Full Screen", b"toggleFullScreen:", "f", CMD | _CTRL, tgt=None),
    ], main)

    window_menu = submenu("Window", [
        item("Minimize", b"performMiniaturize:", "m", tgt=None),
        item("Zoom", b"performZoom:", tgt=None),
        sep(),
        item("Tasks", b"showTasks:", "T", _ALT | _SHIFT),
        sep(),
        item("Bring All to Front", b"arrangeInFront:", tgt=None),
    ], main)
    NSApp.setWindowsMenu_(window_menu)

    help_menu = submenu("Help", [
        item("Show App Logs in Finder", b"showLogs:"),
        item("Save Diagnostics…", b"saveDiagnostics:"),
    ], main)
    NSApp.setHelpMenu_(help_menu)

    return main
