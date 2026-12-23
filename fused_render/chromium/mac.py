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
import time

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

#: The browser-profile initialiser (D1741 / SPEC BT-15): an engine whose
#: view answers it keeps each profile's cookies in a store of its own; an
#: older one has none, and every browser tab uses the global store.
PROFILE_SEL = b"initWithFrame:engine:profilePath:"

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
    if not chromium.macos_supported():
        raise RuntimeError(f"engine needs macOS {chromium.min_macos()}")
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
    _before_engine_start(cache)
    from fused_render import browser_policy
    from fused_render.mac_window import THEME_HANDLER_NAME, USER_AGENT_MARKER

    # Every page of every view gets these shims — a web page in a browser
    # tab too (SPEC §58), whose messages go to that view's own delegate
    # (`browser_views._BrowserDelegate`), never to a window's.
    engine = engine_cls.startWithEngineDirectory_cachePath_userAgentProduct_scriptMessageHandlerNames_(
        engine_dir, cache, _user_agent_product(engine_cls, USER_AGENT_MARKER),
        [THEME_HANDLER_NAME, window_policy.WORKSPACE_HANDLER_NAME, browser_policy.HANDLER_NAME])
    if engine is None:
        raise RuntimeError(engine_cls.lastError() or "CEF failed to start")
    with _lock:
        _loaded["engine"] = engine
    logger.info("chromium engine started: CEF %s from %s; %s", engine.cefVersion(), engine_dir,
                sandbox_line(engine))
    _register_store_release()


def _user_agent_product(engine_cls, marker: str) -> str:
    """The product the engine's user-agent ends with. An engine that says
    its Chromium major (`+chromeMajorVersion`) takes a whole product with a
    current Chrome token (D1751); an older one prefixes its own token to the
    marker, as before."""
    from fused_render import browser_policy

    try:
        answers = getattr(engine_cls, "respondsToSelector_", None)
        if answers is not None and answers(b"chromeMajorVersion"):
            return browser_policy.user_agent_product(marker, int(engine_cls.chromeMajorVersion()))
    except Exception:  # noqa: BLE001 — the marker alone still starts the engine
        logger.warning("chromium: could not read the engine's Chrome version", exc_info=True)
    return marker


#: The engine's sandbox report (D1761): an engine that answers it says
#: whether its helpers run in Chromium's macOS sandbox and, when not, why.
SANDBOX_SEL = b"sandboxed"


def sandbox_line(engine) -> str:
    """One line for the start log: "sandbox on", or "sandbox OFF (<why>)"
    (the engine sits outside the host's .app — a dev checkout — or
    FR_NO_SANDBOX=1), or "sandbox unknown" for an engine too old to say."""
    responds = getattr(engine, "respondsToSelector_", None)
    if responds is None or not responds(SANDBOX_SEL):
        return "sandbox unknown (engine predates the report)"
    if engine.sandboxed():
        return "sandbox on"
    return f"sandbox OFF ({engine.sandboxNote() or 'no reason given'})"


def _register_store_release() -> None:
    """The server runs in THIS process (uvicorn on a thread of the AppKit
    app, `app._start_server_thread`): a profile deleted while the app runs
    has its store removed as soon as the engine lets it go
    (`release_store`), not only at the next start (D1741 / SPEC BT-15)."""
    try:
        from fused_render.shell import browser_profiles
    except ImportError:
        return
    hook = getattr(browser_profiles, "set_store_release", None)
    if hook is not None:
        hook(release_store)


#: `release_store`: how long a delete waits for the store's last browser to
#: finish closing, and the grace after the engine first says "free".
RELEASE_WAIT_S = 3.0
RELEASE_GRACE_S = 0.5
_MAIN_CALL_TIMEOUT_S = 2.0


def _ask_on_main(fn, default):
    """``fn()`` on AppKit's main thread, waited for from another thread;
    ``default`` when the main thread does not answer in time."""
    from Foundation import NSThread
    from PyObjCTools import AppHelper

    if NSThread.isMainThread():
        return fn()
    box: dict = {}
    done = threading.Event()

    def run() -> None:
        try:
            box["v"] = fn()
        except Exception:  # noqa: BLE001 — the default stands
            logger.debug("main-thread call failed", exc_info=True)
        finally:
            done.set()

    AppHelper.callAfter(run)
    if not done.wait(_MAIN_CALL_TIMEOUT_S):
        return default
    return box.get("v", default)


def release_store(store: str) -> bool:
    """`browser_profiles.set_store_release`'s hook: True once the engine
    holds the store at ``store`` no more — `profile_in_use` says NO, and
    still NO after `RELEASE_GRACE_S` (contract §3). Waits up to
    `RELEASE_WAIT_S` for a browser that is still closing. Called from the
    server's thread; on the main thread it never waits (False = the next
    start removes the store)."""
    from Foundation import NSThread

    if NSThread.isMainThread():
        return False
    deadline = time.monotonic() + RELEASE_WAIT_S
    while True:
        if not _ask_on_main(lambda: profile_in_use(store), True):
            time.sleep(RELEASE_GRACE_S)
            if not _ask_on_main(lambda: profile_in_use(store), True):
                return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.25)


def _before_engine_start(cache: str) -> None:
    """The browser profiles' chores that must run while no context holds
    a store (the Personal cookie migration, deleting stores marked
    deleted): `fused_render.shell.browser_profiles.before_engine_start`,
    when that module is there. Nothing it does may stop the engine."""
    try:
        from fused_render.shell import browser_profiles
    except ImportError:
        return
    hook = getattr(browser_profiles, "before_engine_start", None)
    if hook is None:
        return
    try:
        hook(cache)
    except Exception:  # noqa: BLE001 — the engine starts regardless
        logger.exception("browser profiles: start-up chores failed")


def engine():
    return _loaded.get("engine")


def profiles_supported() -> bool:
    """Does this process's engine keep browser profiles apart? The engine is
    up and its view answers `PROFILE_SEL` (the probe style of
    `canvas_layout_shot_mac.DEVTOOLS_SEL`)."""
    if engine() is None:
        return False
    try:
        view_cls = objc.lookUpClass("FRChromiumView")
    except objc.nosuchclass_error:
        return False
    return bool(view_cls.instancesRespondToSelector_(PROFILE_SEL))


def profile_in_use(store: str) -> bool:
    """Does a view (or a browser still closing) hold the store at
    ``store``? Unknown (an old engine, no engine) counts as in use: a store
    is only deleted on a certain NO."""
    eng = engine()
    if eng is None or not eng.respondsToSelector_(b"isProfileInUse:"):
        return True
    return bool(eng.isProfileInUse_(store))


def shutdown() -> None:
    """At quit, after every window closed: CEF wants an orderly shutdown or
    it leaves helper processes behind."""
    eng = _loaded.pop("engine", None)
    try:
        from fused_render.shell import browser_profiles

        browser_profiles.set_store_release(None)
    except Exception:  # noqa: BLE001 — exiting regardless
        pass
    if eng is not None:
        try:
            eng.shutdown()
        except Exception:  # noqa: BLE001 — exiting regardless
            logger.debug("chromium shutdown failed", exc_info=True)


def make_view(frame, profile_path: str | None = None) -> object:
    """A fresh `FRChromiumView` for a window (no browser yet: `loadRequest:`
    or a popup adoption creates it). ``profile_path``: the browser profile
    store its cookies and site data live in (`chromium.profile_store`);
    None = the global store. A store the engine cannot use is a
    RuntimeError, never the global store instead (D1741 / SPEC BT-15)."""
    view_cls = objc.lookUpClass("FRChromiumView")
    if not profile_path:
        return view_cls.alloc().initWithFrame_engine_(frame, engine())
    if not profiles_supported():
        raise RuntimeError("this engine has no browser profiles")
    store = engine().validProfilePath_(profile_path)
    if store is None:
        raise RuntimeError(f"not a profile store of this engine: {profile_path}")
    profile_path = str(store)
    # Owner-only, as the root (`_load`): the store holds a profile's logins.
    os.makedirs(profile_path, mode=0o700, exist_ok=True)
    os.chmod(profile_path, 0o700)
    view = view_cls.alloc().initWithFrame_engine_profilePath_(frame, engine(), profile_path)
    if view is None:
        raise RuntimeError(f"the engine refused the profile store {profile_path}")
    return view


def make_delegate(manager, window):
    return _ChromiumDelegate.alloc().initWithManager_window_(manager, window)


def _open_external_from(manager, window, url) -> None:
    """An external link of ``window``'s own page: a browser TAB of that
    window while it has browser tabs on (SPEC §58, `browser_views`), else the
    default browser as ever. Only a web address is a tab — a deep link
    (`fused-render://`, `mailto:`) always leaves through LaunchServices."""
    browser = getattr(window, "browser", None)
    if browser is not None and window_policy.classify(url, manager.port) == "external":
        try:
            if browser.open_tab(url):
                return
        except Exception:  # noqa: BLE001 — the link still opens somewhere
            logger.exception("could not open %s as a browser tab", url)
    from fused_render.mac_window import _open_external

    _open_external(url)


def _drop_browser_views(window) -> None:
    """The host page of ``window`` died: its browser tabs' views go with it
    (SPEC §58). Left over a dead page they would cover it and keep the
    window's Reload for themselves, so a second crash — the one no automatic
    reload follows — could not be recovered with ⌘R. The reloaded host's
    hello builds them again (`WindowManager.browser_message`)."""
    browser = getattr(window, "browser", None)
    if browser is None:
        return
    try:
        browser.close_all()
    except Exception:  # noqa: BLE001 — the window is recovering: nothing here may stop it
        logger.debug("closing browser views after a renderer crash failed", exc_info=True)
    window.browser = None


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
            _open_external_from(self._manager, self._window, url)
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
        if window is not None:
            _drop_browser_views(window)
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
            _open_external_from(self._manager, window, url)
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
        panel = NSOpenPanel.openPanel()
        panel.setCanChooseFiles_(True)
        panel.setCanChooseDirectories_(bool(directories))
        panel.setAllowsMultipleSelection_(bool(multiple))
        if panel.runModal() == NSModalResponseOK:
            return [str(u.path()) for u in panel.URLs()]
        return None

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
            from fused_render import browser_policy

            if str(name) == browser_policy.HANDLER_NAME:
                # The host document driving its browser tabs' views (SPEC
                # §58). Main frame only, like the channel above.
                if window is not None:
                    self._manager.browser_message(window, body)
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
