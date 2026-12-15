"""The macOS half of the Chromium engine: loading the unpacked framework and
giving `mac_window.py` a view that fits where its WKWebView goes.

`FusedChromium.framework` (source in `native/`) wraps the Chromium Embedded
Framework in one `NSView` subclass, `FRChromiumView`, whose surface mirrors
the WKWebView selectors `mac_window` uses (`URL`/`title`/`canGoBack`/`canGoForward` under KVO,
`loadRequest:`, `reload`, `goBack`, `evaluateJavaScript:completionHandler:`,
…) and one delegate protocol, `FRChromiumViewDelegate`, that asks the same
questions WebKit's navigation/UI/download delegates ask. `_ChromiumDelegate`
below answers them with the SAME `window_policy` calls `_WebDelegate` makes,
so a window behaves the same whichever engine draws it: external links go
to the browser, `target=_blank` opens a window, downloads land in
~/Downloads, `alert()` is an NSAlert, camera/mic of our own origin is
granted.

What differs, by design:

* one engine process tree per app (the browser process lives in-process; a
  renderer per window), started on the first Chromium window and shut down
  at quit (`shutdown`) — CEF cannot be initialised twice in a process, so
  switching the preference off does NOT shut it down;
* its own profile (`chromium.profile_dir()`): Chromium's localStorage
  is not WebKit's, so the shell's state (sidebar, bookmarks cache) is per
  engine; the server-side state is shared as always;
* `evaluateJavaScript:` cannot return a value (CEF has no synchronous eval
  outside DevTools) — every caller in this app passes no completion; what
  needs a value calls `callDevToolsMethod:paramsJSON:completionHandler:`
  (the canvas layout picture, `canvas_layout_shot_mac`);
* `window.print()` and the print panel are Chromium's own (it prints the
  calling frame itself), and "Inspect Element" opens Chromium's DevTools.

The delegate methods carry explicit Objective-C type signatures: the
framework declares integer and BOOL returns, and PyObjC would otherwise
infer `id` for a Python method and hand Chromium garbage.

macOS only; never imported at module level by anything that runs elsewhere.
"""
from __future__ import annotations

import logging
import os
import threading

import objc
from AppKit import (
    NSAlert,
    NSAlertFirstButtonReturn,
    NSMakeRect,
    NSModalResponseOK,
    NSObject,
    NSOpenPanel,
    NSTextField,
)

from fused_render import chromium, window_policy

logger = logging.getLogger(__name__)

# PyObjC type encodings (64-bit): q = NSInteger, Q = NSUInteger, Z = BOOL.
_SIG_POLICY_ACTION = b"q@:@@"
_SIG_POLICY_RESPONSE = b"q@:@@ZZ@"

# FRNavigationPolicy (FRChromiumView.h)
POLICY_ALLOW, POLICY_CANCEL, POLICY_DOWNLOAD = 0, 1, 2

# Chromium's context-menu commands arrive under WebKit's identifiers (the
# framework translates), so `window_policy.context_menu_item` applies as is.

_lock = threading.Lock()
_loaded: dict = {}   # "ok": bool, "error": str, "engine": FRChromiumEngine


def _sig(signature: bytes):
    """Decorator: a delegate method with an explicit ObjC type signature."""
    def wrap(fn):
        return objc.selector(fn, signature=signature)
    return wrap


# ---- loading ------------------------------------------------------------------

def available() -> bool:
    """True once the framework is loaded into this process and the engine
    started; False (and a logged reason) otherwise. Idempotent; the first
    call does the work, on the main thread."""
    with _lock:
        if "ok" in _loaded:
            return _loaded["ok"]
    try:
        _load()
        ok = True
    except Exception as exc:  # noqa: BLE001 — every failure means "use WebKit"
        logger.warning("chromium engine unavailable: %s", exc)
        with _lock:
            _loaded["ok"] = False
            _loaded["error"] = str(exc)
        return False
    with _lock:
        _loaded["ok"] = ok
    return ok


def load_error() -> str | None:
    return _loaded.get("error")


def _load() -> None:
    if not chromium.is_ready():
        raise RuntimeError("engine not on disk")
    engine_dir = chromium.engine_dir()
    fw = chromium.framework_path()
    # scan_classes=False: the default copies EVERY Objective-C class in the
    # process into `globals()`, building a Python proxy for each (~65k classes,
    # ~215 MB and ~0.9 s on the main thread). Only the two classes fetched by
    # name with `lookUpClass` are ever used.
    objc.loadBundle("FusedChromium", globals(), bundle_path=fw, scan_classes=False)
    engine_cls = objc.lookUpClass("FRChromiumEngine")
    cache = chromium.profile_dir()
    # Owner-only, and enforced on an existing dir too: with the mock keychain
    # the file mode is what guards the profile (cookies, local storage).
    os.makedirs(cache, mode=0o700, exist_ok=True)
    os.chmod(cache, 0o700)
    from fused_render.mac_window import THEME_HANDLER_NAME, USER_AGENT_MARKER

    engine = engine_cls.startWithEngineDirectory_cachePath_userAgentProduct_scriptMessageHandlerNames_(
        engine_dir, cache, USER_AGENT_MARKER,
        [THEME_HANDLER_NAME, window_policy.WORKSPACE_HANDLER_NAME])
    if engine is None:
        raise RuntimeError(engine_cls.lastError() or "CEF failed to start")
    with _lock:
        _loaded["engine"] = engine
    logger.info("chromium engine started: CEF %s from %s", engine.cefVersion(), engine_dir)
    _apply_tab_rules()


def engine():
    return _loaded.get("engine")


# ---- browser tabs (web tab views, docs/CHROMIUM_ENGINE.md) ------------------------
#
# The engine's tab rules are process-wide and must be set before the first tab
# opens: the server's port (a tab may not reach it on loopback) and the
# schemes a tab may never load. The port is the window manager's, which can be
# built before or after the engine starts (a canvas picture may start it
# first), so whichever comes second applies the rules; only then is the tab
# host installed, so no tab exists before its rules do.

_TAB_INIT_SEL = b"initWithFrame:engine:profilePath:downloadsPath:"
_server_port: dict = {}   # "port": int, set by WindowManager


def set_server_port(port: int) -> None:
    """The app server's port (WindowManager, at start). Main thread."""
    _server_port["port"] = int(port)
    if engine() is not None:
        _apply_tab_rules()


def tab_blocked_schemes() -> list[str]:
    """What a web tab may never load: local files, and the app's deep links
    (`fused-render://relaunch` and friends act on the app)."""
    from fused_render import _flavor

    return ["file", _flavor.scheme()]


def tabs_supported(eng=None) -> bool:
    """Does the loaded framework make web tab views? An engine unpacked by an
    older app does not."""
    eng = eng if eng is not None else engine()
    if eng is None:
        return False
    try:
        view_cls = objc.lookUpClass("FRChromiumView")
        return bool(view_cls.instancesRespondToSelector_(_TAB_INIT_SEL)) and bool(
            eng.respondsToSelector_(b"setTabBlockedLoopbackPort:"))
    except Exception:  # noqa: BLE001 — any doubt: no tabs
        return False


def _apply_tab_rules() -> None:
    """Once both the engine and the port are known: set the tab rules, then
    install the tab host. Never raises (the shell windows must not pay for
    the tabs)."""
    eng = engine()
    port = _server_port.get("port")
    if eng is None or not port:
        return
    try:
        if not tabs_supported(eng):
            logger.info("chromium engine has no web tab views; browser tabs stay off")
            return
        eng.setTabBlockedLoopbackPort_(port)
        eng.setTabBlockedSchemes_(tab_blocked_schemes())
        from fused_render.browser_tabs import mac_host

        mac_host.install()
    except Exception:  # noqa: BLE001
        logger.exception("setting up browser tabs failed; they stay off")


def make_tab_view(frame, profile_path: str, downloads_path: str):
    """A web tab view in the profile whose CEF cache folder is `profile_path`
    (a direct child of the engine's root), or None when the engine refuses
    the folder."""
    eng = engine()
    if eng is None:
        return None
    view_cls = objc.lookUpClass("FRChromiumView")
    return view_cls.alloc().initWithFrame_engine_profilePath_downloadsPath_(
        frame, eng, profile_path, downloads_path)


def make_tab_delegate(sink, tab_id: str):
    return _TabDelegate.alloc().initWithSink_tabId_(sink, tab_id)


def profile_in_use(profile_path: str) -> bool | None:
    """The engine's `isProfileInUse:` (main thread); None without an engine."""
    eng = engine()
    if eng is None:
        return None
    return bool(eng.isProfileInUse_(profile_path))


def shutdown() -> None:
    """At quit, after every window closed: CEF wants an orderly shutdown or
    it leaves helper processes behind. Browser tabs close first (their views
    sit in the tab host's hidden window, which no window close reaches)."""
    import sys

    tabs_ran = "fused_render.browser_tabs.mac_host" in sys.modules
    if tabs_ran:
        try:
            sys.modules["fused_render.browser_tabs.mac_host"].uninstall()
        except Exception:  # noqa: BLE001 — exiting regardless
            logger.debug("closing browser tabs failed", exc_info=True)
    eng = _loaded.pop("engine", None)
    if eng is not None:
        try:
            eng.shutdown()
        except Exception:  # noqa: BLE001 — exiting regardless
            logger.debug("chromium shutdown failed", exc_info=True)
    if tabs_ran:
        # The engine has let go of every profile folder now: seal the encrypted ones (bounded), rather than
        # leave their cookies in plaintext until the next launch. The tab records stay for the next start.
        try:
            from fused_render.browser_tabs import profiles

            profiles.seal_at_quit()
        except Exception:  # noqa: BLE001 — exiting regardless; the next start seals what is left
            logger.debug("sealing browser profiles at quit failed", exc_info=True)


def make_view(frame) -> object:
    """A fresh `FRChromiumView` for a window (no browser yet: `loadRequest:`
    or a popup adoption creates it)."""
    view_cls = objc.lookUpClass("FRChromiumView")
    return view_cls.alloc().initWithFrame_engine_(frame, engine())


def make_delegate(manager, window):
    return _ChromiumDelegate.alloc().initWithManager_window_(manager, window)


def _run_open_panel(multiple, directories):
    """`<input type=file>`: the user's own pick (absolute paths), None for
    cancel. Modal, main thread."""
    panel = NSOpenPanel.openPanel()
    panel.setCanChooseFiles_(True)
    panel.setCanChooseDirectories_(bool(directories))
    panel.setAllowsMultipleSelection_(bool(multiple))
    if panel.runModal() == NSModalResponseOK:
        return [str(u.path()) for u in panel.URLs()]
    return None


# ---- the delegate -----------------------------------------------------------------

class _ChromiumDelegate(NSObject):
    """`FRChromiumViewDelegate` + `NSWindowDelegate` + the KVO observer, one
    per window — the Chromium twin of `mac_window._WebDelegate`. Policy
    decisions are `window_policy`'s; window bookkeeping is the manager's."""

    def initWithManager_window_(self, manager, window):
        self = objc.super(_ChromiumDelegate, self).init()
        if self is None:
            return None
        self._manager = manager
        self._window = window
        self._crash_reloaded = False
        return self

    # ---- navigation -----------------------------------------------------------

    @_sig(_SIG_POLICY_ACTION)
    def chromiumView_decidePolicyForNavigationAction_(self, view, action):
        url = action.URL()
        url = str(url.absoluteString()) if url is not None else None
        from AppKit import NSEventModifierFlagCommand

        verdict = window_policy.navigation_action(
            url, self._manager.port,
            is_main_frame=bool(action.isMainFrame()),
            has_target_frame=bool(action.hasTargetFrame()),
            wants_download=bool(action.isDownload()),
            new_window_modifier=bool(int(action.modifierFlags()) & NSEventModifierFlagCommand)
            or int(action.buttonNumber()) == 2,
        )
        logger.debug("chromium navigation %s -> %s", url, verdict)
        if verdict == "allow":
            return POLICY_ALLOW
        if verdict == "download":
            return POLICY_DOWNLOAD
        if verdict == "new_window":
            # A tab of this window when it is a workspace host (tabs mode).
            self._manager.open_from(url, self._window)
        else:
            from fused_render.mac_window import _open_external

            _open_external(url)
        return POLICY_CANCEL

    @_sig(_SIG_POLICY_RESPONSE)
    def chromiumView_decidePolicyForResponseWithMIMEType_isMainFrame_canShow_contentDisposition_(
            self, view, mime, is_main, can_show, disposition):
        verdict = window_policy.response_action(
            is_main_frame=bool(is_main), can_show_mime=bool(can_show),
            content_disposition=str(disposition) if disposition else None)
        return POLICY_DOWNLOAD if verdict == "download" else POLICY_ALLOW

    @_sig(b"v@:@q@@")
    def chromiumView_didFailNavigationWithCode_URL_description_(self, view, code, url, desc):
        logger.warning("chromium navigation failed (%s): %s — %s", code, desc,
                       url.absoluteString() if url is not None else "?")

    @_sig(b"v@:@")
    def chromiumViewRenderProcessDidTerminate_(self, view):
        # Same contract as WebKit's: one automatic reload per window, ever.
        window = self._window
        label = (window.key or "home") if window is not None else "?"
        if self._crash_reloaded or window is None:
            logger.warning("chromium renderer died under window %s again; not reloading", label)
            return
        url = window.current_url()
        if not url:
            return
        self._crash_reloaded = True
        logger.warning("chromium renderer died under window %s; loading %s once", label, url)
        window.load(url)

    # ---- popups ------------------------------------------------------------------

    @_sig(b"@@:@@")
    def chromiumView_createViewForPopupWithURL_(self, view, url):
        url = str(url.absoluteString()) if url is not None else None
        # `window.open`, target=_blank and the menu's "Open Link in New …"
        # all arrive here, with no window features: in a workspace host an
        # in-app page is a tab of this window (tabs mode, SPEC §56 WS-52).
        window = self._window
        route = window_policy.popup_route(
            url, self._manager.port,
            in_host=window is not None and window.workspace_host, sized=False)
        if route == "tab" and self._manager.send_to_host(window, url):
            return None
        if route in ("tab", "popup"):
            return self._manager.open_chromium_popup(url).webview
        if route == "external":
            from fused_render.mac_window import _open_external

            _open_external(url)
        return None

    @_sig(b"v@:@")
    def chromiumViewDidRequestClose_(self, view):
        window = self._window
        if window is None:
            return
        logger.info("page asked to close its window (%s)", window.key or "home")
        from PyObjCTools import AppHelper

        AppHelper.callAfter(window.close)

    # ---- downloads -----------------------------------------------------------------

    @_sig(b"@@:@@@")
    def chromiumView_destinationForDownloadWithSuggestedFilename_URL_(self, view, suggested, url):
        from fused_render.mac_window import _downloads_dir

        dest = window_policy.download_destination(_downloads_dir(), str(suggested or ""))
        logger.info("download -> %s", dest)
        return dest

    @_sig(b"v@:@@")
    def chromiumView_downloadDidFinish_(self, view, path):
        from AppKit import NSDistributedNotificationCenter

        window_policy.release_download_destination(str(path) if path else None)
        NSDistributedNotificationCenter.defaultCenter().postNotificationName_object_(
            "com.apple.DownloadFileFinished", None)

    @_sig(b"v@:@@@")
    def chromiumView_downloadDidFail_error_(self, view, path, message):
        window_policy.release_download_destination(str(path) if path else None)
        logger.warning("download failed: %s", message)

    # ---- dialogs, pickers, permissions ------------------------------------------------

    @_sig(b"v@:@@")
    def chromiumView_runJavaScriptAlert_(self, view, message):
        alert = NSAlert.alloc().init()
        alert.setMessageText_(str(message))
        alert.addButtonWithTitle_("OK")
        alert.runModal()

    @_sig(b"Z@:@@")
    def chromiumView_runJavaScriptConfirm_(self, view, message):
        alert = NSAlert.alloc().init()
        alert.setMessageText_(str(message))
        alert.addButtonWithTitle_("OK")
        alert.addButtonWithTitle_("Cancel")
        return alert.runModal() == NSAlertFirstButtonReturn

    @_sig(b"@@:@@@")
    def chromiumView_runJavaScriptPrompt_defaultText_(self, view, prompt, default_text):
        alert = NSAlert.alloc().init()
        alert.setMessageText_(str(prompt))
        alert.addButtonWithTitle_("OK")
        alert.addButtonWithTitle_("Cancel")
        field = NSTextField.alloc().initWithFrame_(NSMakeRect(0, 0, 300, 24))
        field.setStringValue_(str(default_text or ""))
        alert.setAccessoryView_(field)
        alert.window().setInitialFirstResponder_(field)
        if alert.runModal() == NSAlertFirstButtonReturn:
            return str(field.stringValue())
        return None

    @_sig(b"@@:@ZZ")
    def chromiumView_runOpenPanelAllowingMultiple_directories_(self, view, multiple, directories):
        return _run_open_panel(multiple, directories)

    @_sig(b"Z@:@@@")
    def chromiumView_allowPermission_forOrigin_(self, view, kind, origin):
        # Camera/mic/geolocation from our own origin: granted (TCC still
        # gates the hardware). Anything else: denied — same as WebKit's path
        # for geolocation; for media WebKit showed its own prompt, which
        # Chromium does not offer here.
        #
        # "multiple_downloads" (Chromium's automatic-downloads limiter, which
        # WebKit never had): granted for every origin. A frame may already
        # download once without asking, and a denial latches the page to "no
        # downloads" until it reloads — a workbench canvas framed from its own
        # origin could download one file from its file explorer and then
        # none. Every download still lands under ~/Downloads by
        # `download_destination`. The engine sets the limiter's content
        # setting to "allow" at start-up (FRCefApp::OnContextInitialized), so
        # this prompt should no longer be raised at all; granting it stays as
        # the fallback.
        if kind == "multiple_downloads":
            logger.info("multiple downloads from %s -> grant",
                        origin.absoluteString() if origin is not None else "?")
            return True
        own = False
        if origin is not None:
            port = origin.port()
            own = window_policy.is_own_origin(
                str(origin.host() or ""), int(port) if port is not None else None,
                self._manager.port)
        logger.info("%s permission request from %s -> %s", kind,
                    origin.absoluteString() if origin is not None else "?",
                    "grant" if own else "deny")
        return own

    # ---- the right-click menu -----------------------------------------------------------

    @_sig(b"@@:@@@@@@")
    def chromiumView_titleForContextMenuItem_linkURL_imageURL_mediaURL_proposedTitle_(
            self, view, identifier, link, image, media, title):
        def s(u):
            return str(u.absoluteString()) if u is not None else None
        try:
            window = self._window
            verdict, new_title = window_policy.context_menu_item(
                str(identifier) if identifier else None, self._manager.port,
                image_url=s(image), link_url=s(link), media_url=s(media),
                in_host=window is not None and window.workspace_host)
        except Exception:  # noqa: BLE001 — never lose the whole menu to one item
            logger.exception("context menu curation failed; keeping %s", identifier)
            return title
        if verdict == "drop":
            return None
        if verdict == "retitle":
            return new_title
        return title

    # ---- the page's bridge ---------------------------------------------------------------

    @_sig(b"v@:@@@")
    def chromiumView_didReceiveScriptMessage_body_(self, view, name, body):
        from fused_render.mac_window import THEME_HANDLER_NAME, THEME_PREFS

        try:
            window = self._window
            if str(name) == window_policy.WORKSPACE_HANDLER_NAME:
                # Whether this window's top document is a workspace host.
                # Main frame only, as WebKit's bridge: the framework drops a
                # script message sent from any other frame before it gets
                # here (FRChromiumView.mm, `frame->IsMain()`), so a tab's
                # frame cannot clear the flag or ask for a window.
                if window is not None:
                    self._manager.workspace_message(window, body)
                return
            if str(name) != THEME_HANDLER_NAME:
                return
            pref = str(body)
            if pref in THEME_PREFS and window is not None:
                window.set_theme_pref(pref)
        except Exception:  # noqa: BLE001 — a bad message must not hurt the app
            logger.debug("script message failed", exc_info=True)

    @_sig(b"v@:@Z")
    def chromiumView_fullscreenDidChange_(self, view, on):
        window = self._window
        if window is None or window.ns is None:
            return
        # `requestFullscreen()` → the window goes full screen like Safari's;
        # exiting (Esc) brings it back. 16384 = NSWindowStyleMaskFullScreen.
        is_full = bool(int(window.ns.styleMask()) & (1 << 14))
        if bool(on) != is_full:
            window.ns.toggleFullScreen_(None)

    # ---- KVO: title and URL follow the page (shared with _WebDelegate) ----------------

    def observeValueForKeyPath_ofObject_change_context_(self, key, obj, change, ctx):
        from fused_render.mac_window import follow_page

        follow_page(self._manager, self._window, key, obj)

    # ---- NSWindowDelegate -----------------------------------------------------------------

    def windowWillClose_(self, notification):
        self._manager._forget(self._window)

    def windowDidBecomeKey_(self, notification):
        self._manager._touch(self._window)

    # A window's size and place are in the session (SPEC §56 WS-57): a move
    # or a resize notes the frame and saves it (`mac_window.frame_moved`).
    def windowDidMove_(self, notification):
        from fused_render.mac_window import frame_moved

        frame_moved(self._manager, self._window)

    def windowDidResize_(self, notification):
        from fused_render.mac_window import frame_moved

        frame_moved(self._manager, self._window)


# ---- the web tab delegate ------------------------------------------------------------

class _TabDelegate(NSObject):
    """`FRChromiumViewDelegate` + the KVO observer of one browser tab's view
    (a web tab view, `make_tab_view`). Unlike `_ChromiumDelegate` it never
    applies the shell's policy: a tab navigates in place (the engine's tab
    rules already refuse this server's loopback port and the blocked
    schemes), every permission is denied, JavaScript dialogs answer at once
    without a panel (alert: dismissed, confirm: Cancel, prompt: cancelled; an
    agent sees them as `Page.javascriptDialog*` events), script messages are
    ignored, downloads land in the profile's downloads folder by themselves
    (no destination method on purpose). Everything else goes to `sink`, the
    tab host's `TabCore`, by tab id. Every method answers even when its body
    fails: an exception inside an engine callback would end the app."""

    def initWithSink_tabId_(self, sink, tab_id):
        self = objc.super(_TabDelegate, self).init()
        if self is None:
            return None
        self._sink = sink
        self._tab_id = tab_id
        return self

    def _tell(self, name, *args):
        sink = self._sink
        if sink is None:
            return None
        try:
            return getattr(sink, name)(self._tab_id, *args)
        except Exception:  # noqa: BLE001
            logger.exception("browser tab %s: %s failed", self._tab_id, name)
            return None

    # ---- navigation: in place --------------------------------------------------

    @_sig(_SIG_POLICY_ACTION)
    def chromiumView_decidePolicyForNavigationAction_(self, view, action):
        return POLICY_ALLOW

    @_sig(_SIG_POLICY_RESPONSE)
    def chromiumView_decidePolicyForResponseWithMIMEType_isMainFrame_canShow_contentDisposition_(
            self, view, mime, is_main, can_show, disposition):
        try:
            verdict = window_policy.response_action(
                is_main_frame=bool(is_main), can_show_mime=bool(can_show),
                content_disposition=str(disposition) if disposition else None)
        except Exception:  # noqa: BLE001
            verdict = "allow"
        return POLICY_DOWNLOAD if verdict == "download" else POLICY_ALLOW

    @_sig(b"v@:@q@@")
    def chromiumView_didFailNavigationWithCode_URL_description_(self, view, code, url, desc):
        try:
            u = str(url.absoluteString()) if url is not None else ""
        except Exception:  # noqa: BLE001
            u = ""
        self._tell("on_nav_failed", int(code), u, str(desc or ""))

    @_sig(b"v@:@")
    def chromiumViewRenderProcessDidTerminate_(self, view):
        self._tell("on_crash")

    @_sig(b"v@:@")
    def chromiumViewDidRequestClose_(self, view):
        self._tell("on_close_request")

    # ---- popups: a new tab in the same profile ------------------------------------

    @_sig(b"@@:@@")
    def chromiumView_createViewForPopupWithURL_(self, view, url):
        return None  # never asked for a web tab view; no popup view if it is

    @_sig(b"v@:@@Z")
    def chromiumView_didRequestPopupWithURL_userGesture_(self, view, url, gesture):
        try:
            u = str(url.absoluteString()) if url is not None else ""
        except Exception:  # noqa: BLE001
            u = ""
        self._tell("on_popup", u, bool(gesture))

    # ---- DevTools -----------------------------------------------------------------

    @_sig(b"v@:@@@")
    def chromiumView_didReceiveDevToolsEvent_paramsJSON_(self, view, method, params_json):
        self._tell("on_event", str(method) if method is not None else "",
                   str(params_json) if params_json is not None else "")

    @_sig(b"v@:@")
    def chromiumViewDevToolsAgentDidDetach_(self, view):
        self._tell("on_detach")

    # ---- downloads (the engine names and places them) -------------------------------

    @_sig(b"v@:@@")
    def chromiumView_downloadDidFinish_(self, view, path):
        logger.info("browser tab %s: download saved", self._tab_id)

    @_sig(b"v@:@@@")
    def chromiumView_downloadDidFail_error_(self, view, path, message):
        logger.warning("browser tab %s: download failed: %s", self._tab_id, message)

    # ---- dialogs, pickers, permissions ------------------------------------------------

    @_sig(b"v@:@@")
    def chromiumView_runJavaScriptAlert_(self, view, message):
        logger.info("browser tab %s: alert() dismissed", self._tab_id)

    @_sig(b"Z@:@@")
    def chromiumView_runJavaScriptConfirm_(self, view, message):
        logger.info("browser tab %s: confirm() answered Cancel", self._tab_id)
        return False

    @_sig(b"@@:@@@")
    def chromiumView_runJavaScriptPrompt_defaultText_(self, view, prompt, default_text):
        logger.info("browser tab %s: prompt() cancelled", self._tab_id)
        return None

    @_sig(b"@@:@ZZ")
    def chromiumView_runOpenPanelAllowingMultiple_directories_(self, view, multiple, directories):
        # The user's own picker, and only on a tab they can see: a background
        # tab (an agent's) never pops a modal panel. Agents have no upload tool (D1695).
        if not self._tell("may_open_panel"):
            return None
        try:
            return _run_open_panel(multiple, directories)
        except Exception:  # noqa: BLE001
            logger.exception("browser tab %s: file picker failed", self._tab_id)
            return None

    @_sig(b"Z@:@@@")
    def chromiumView_allowPermission_forOrigin_(self, view, kind, origin):
        try:
            where = str(origin.absoluteString()) if origin is not None else "?"
        except Exception:  # noqa: BLE001
            where = "?"
        logger.info("browser tab %s: %s permission request from %s -> deny", self._tab_id, kind, where)
        return False

    # ---- the right-click menu -----------------------------------------------------------

    @_sig(b"@@:@@@@@@")
    def chromiumView_titleForContextMenuItem_linkURL_imageURL_mediaURL_proposedTitle_(
            self, view, identifier, link, image, media, title):
        try:
            from fused_render.browser_tabs.host_logic import tab_context_menu_title

            def s(u):
                return str(u.absoluteString()) if u is not None else None
            return tab_context_menu_title(
                str(identifier) if identifier else None, link_url=s(link), image_url=s(image),
                media_url=s(media), proposed=title)
        except Exception:  # noqa: BLE001 — never lose the whole menu to one item
            logger.exception("browser tab context menu failed; keeping %s", identifier)
            return title

    # ---- what a tab never gets ------------------------------------------------------------

    @_sig(b"v@:@@@")
    def chromiumView_didReceiveScriptMessage_body_(self, view, name, body):
        # A web page has no bridge to the app: the engine installs no shims in
        # a tab and drops their messages; anything that arrives anyway is ignored.
        return None

    @_sig(b"v@:@Z")
    def chromiumView_fullscreenDidChange_(self, view, on):
        # The view is one rect of a shell window; making the window full screen
        # would not make the page fill it. Not supported yet.
        logger.info("browser tab %s: fullscreen %s (not applied)", self._tab_id, "on" if on else "off")

    # ---- KVO: url, title, loading, back/forward ----------------------------------------

    def observeValueForKeyPath_ofObject_change_context_(self, key, obj, change, ctx):
        self._tell("on_view_changed")
