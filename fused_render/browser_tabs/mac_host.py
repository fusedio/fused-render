"""The macOS `TabHost`: browser tabs as web tab views of the app's own
Chromium engine (`FRChromiumView`, docs/CHROMIUM_ENGINE.md "Web tab views").

One view per tab, made in the request context of the tab's profile. A view
lives in ONE hidden host window while no window shows it (the
`canvas_layout_shot_mac` recipe: borderless, far off every screen, alpha 0,
ignores the mouse, ordered front so CEF treats it as a live window), and is
moved over a workspace window when the tab's page shows it
(`place(tab_id, window, rect)`, from the host page's ``browser:`` message),
back when it hides or its window closes. One hidden window for every tab, not
one each: a CEF browser only needs some window to live in, views at the same
spot in an invisible window cost nothing (the engine never backgrounds
occluded windows), and one window is one less thing for the window server
and for quit to track.

Threading: the server calls this from its threads; every engine and AppKit
call is made on the main thread (`AppHelper.callAfter`) and nothing here ever
waits for the main thread from the main thread. `send` returns at once and
its `on_result` runs exactly once (the engine's reply, the tab closing, the
tab being unknown); `place` and `window_gone` come from the main thread (the
window's script message, its close) and run there at once, so a window close
moves its tab views out before its content is torn down.

The decisions (coordinates, the per-tab state machine, what state to report)
are `host_logic`'s and tested on every OS; this module is the thin AppKit
adapter (`_AppKitOps`) plus the thread hop. macOS only at run time; importable
anywhere (AppKit is imported where it is used).
"""
from __future__ import annotations

import logging
import sys
import threading

from fused_render.browser_tabs.host import (
    NO_ENGINE,
    HostUnavailable,
    get_host,
    set_host,
)
from fused_render.browser_tabs.host_logic import (
    HIDDEN_SIZE,
    KVO_KEYS,
    OnceCallback,
    ReleaseProbe,
    TabCore,
    safe_url,
)

log = logging.getLogger(__name__)

#: How long a server thread waits for the main thread to answer "is this
#: profile still in use?" (the seal wait polls it; a busy main thread is
#: "not known yet", asked again on the next poll).
PROBE_WAIT_S = 1.0


def _call_after(fn) -> None:
    from PyObjCTools import AppHelper

    AppHelper.callAfter(fn)


def _call_later(delay: float, fn) -> None:
    from PyObjCTools import AppHelper

    AppHelper.callLater(delay, fn)


def _is_main_thread() -> bool:
    try:
        from Foundation import NSThread

        return bool(NSThread.isMainThread())
    except Exception:  # noqa: BLE001 — no Foundation: not the app's main thread
        return False


def _engine_ready() -> bool:
    """In the desktop app, with the Chromium engine started (and still up)."""
    if sys.platform != "darwin":
        return False
    try:
        from fused_render import canvas_layout_shot_mac

        if not canvas_layout_shot_mac.usable():
            return False
        from fused_render.chromium import mac as chromium_mac

        return chromium_mac.engine() is not None
    except Exception:  # noqa: BLE001
        return False


class MacTabHost:
    """`browser_tabs.host.TabHost` on the app's engine. The collaborators are
    parameters so the tests can run the whole host with fakes."""

    def __init__(self, ops=None, call_after=None, call_later=None, is_main=None, ready=None,
                 in_use=None):
        self._call_after = call_after or _call_after
        self._call_later_fn = call_later or _call_later
        self._is_main = is_main or _is_main_thread
        self._ready = ready or _engine_ready
        self._in_use = in_use or _profile_in_use
        self.core = TabCore(ops if ops is not None else _AppKitOps(), later=self._later,
                            later_after=self._later_after)
        self._shut = False

    # -- the hop ---------------------------------------------------------------------
    def _later(self, fn) -> None:
        self._call_after(self._guard(fn))

    def _later_after(self, delay: float, fn) -> None:
        self._call_later_fn(delay, self._guard(fn))

    @staticmethod
    def _guard(fn):
        def run():
            try:
                fn()
            except Exception:  # noqa: BLE001 — never into the run loop
                log.exception("browser tab host step failed")
        return run

    def _hop(self, fn, *args) -> None:
        if self._shut:
            raise HostUnavailable(NO_ENGINE)
        try:
            self._call_after(self._guard(lambda: fn(*args)))
        except Exception as e:  # noqa: BLE001 — no main thread to hand it to
            raise HostUnavailable(f"the app's engine cannot be reached ({e})") from None

    # -- TabHost ---------------------------------------------------------------------
    def usable(self) -> tuple[bool, str]:
        if self._shut or not self._ready():
            return False, NO_ENGINE
        return True, ""

    def create(self, tab_id: str, cache_path: str, url: str, downloads_dir: str) -> None:
        self._hop(self.core.create, tab_id, cache_path, url, downloads_dir)

    def close(self, tab_id: str) -> None:
        self._hop(self.core.close, tab_id)

    def send(self, tab_id: str, method: str, params: dict, on_result) -> None:
        cb = OnceCallback(on_result)

        def run():
            try:
                self.core.send(tab_id, method, params, cb)
            except Exception as e:  # noqa: BLE001
                cb(None, f"the call could not be made ({e})")
        if self._shut:
            cb(None, NO_ENGINE)
            return
        try:
            self._call_after(run)
        except Exception as e:  # noqa: BLE001
            cb(None, f"the app's engine cannot be reached ({e})")

    def set_event_sink(self, tab_id: str, sink) -> None:
        self.core.set_event_sink(tab_id, sink)

    def set_state_sink(self, sink) -> None:
        self.core.set_state_sink(sink)

    def navigate(self, tab_id: str, url: str) -> None:
        self._hop(self.core.navigate, tab_id, url)

    def back(self, tab_id: str) -> None:
        self._hop(self.core.back, tab_id)

    def forward(self, tab_id: str) -> None:
        self._hop(self.core.forward, tab_id)

    def reload(self, tab_id: str) -> None:
        self._hop(self.core.reload, tab_id)

    def stop(self, tab_id: str) -> None:
        self._hop(self.core.stop, tab_id)

    def place(self, tab_id: str, window_key, rect) -> None:
        """At once on the main thread (the window's message arrives there, and a
        hop would lag the view behind a live resize); hopped from elsewhere."""
        if self._shut:
            return
        if self._is_main():
            self._guard(lambda: self.core.place(tab_id, window_key, rect))()
        else:
            self._hop(self.core.place, tab_id, window_key, rect)

    # -- beyond the protocol (used when present) --------------------------------------
    def window_gone(self, window_key) -> None:
        """A window is closing or its page started over: its tab views go back
        to the hidden window. Synchronous on the main thread."""
        if self._is_main():
            self._guard(lambda: self.core.window_gone(window_key))()
        elif not self._shut:
            self._hop(self.core.window_gone, window_key)

    def release_probe(self, cache_path: str):
        """`files_released` for `profiles.release`: the engine's own "no view
        holds this profile" plus a grace for CEF to close its files."""
        return ReleaseProbe(lambda: self.profile_in_use(cache_path))

    def profile_in_use(self, cache_path: str) -> bool | None:
        """`isProfileInUse:` asked on the main thread; None when it does not
        answer within PROBE_WAIT_S (or there is no engine)."""
        if self._is_main():
            return self._in_use(cache_path)
        box: dict = {}
        done = threading.Event()

        def ask():
            try:
                box["v"] = self._in_use(cache_path)
            except Exception:  # noqa: BLE001
                log.debug("isProfileInUse failed", exc_info=True)
            finally:
                done.set()
        try:
            self._call_after(ask)
        except Exception:  # noqa: BLE001
            return None
        if not done.wait(PROBE_WAIT_S):
            return None
        return box.get("v")

    def shutdown(self) -> None:
        """Quit, main thread, before the engine shuts down: every view closes;
        the registry's records stay for the next start."""
        self._shut = True
        self.core.shutdown()


def _profile_in_use(cache_path: str):
    from fused_render.chromium import mac as chromium_mac

    return chromium_mac.profile_in_use(cache_path)


# ---- the AppKit adapter ----------------------------------------------------------

class _AppKitOps:
    """The few AppKit / FRChromiumView calls `TabCore` makes. Main thread."""

    def __init__(self):
        self._hidden = None
        self._metadata = False

    def make_view(self, cache_path, downloads_dir):
        from AppKit import NSMakeRect

        from fused_render.chromium import mac as chromium_mac

        return chromium_mac.make_tab_view(NSMakeRect(0, 0, *HIDDEN_SIZE), cache_path, downloads_dir)

    def make_delegate(self, core, tab_id):
        from fused_render.chromium import mac as chromium_mac

        return chromium_mac.make_tab_delegate(core, tab_id)

    def attach(self, view, delegate):
        from Foundation import NSKeyValueObservingOptionNew

        view.setDelegate_(delegate)  # weak in the view: TabCore keeps it
        for key in KVO_KEYS:
            view.addObserver_forKeyPath_options_context_(delegate, key, NSKeyValueObservingOptionNew, None)

    def detach(self, view, delegate):
        for key in KVO_KEYS:
            try:
                view.removeObserver_forKeyPath_(delegate, key)
            except Exception:  # noqa: BLE001 — not observed: nothing to undo
                pass
        view.setDelegate_(None)
        delegate._sink = None

    def hidden_parent(self):
        if self._hidden is None:
            from AppKit import (
                NSBackingStoreBuffered,
                NSView,
                NSWindow,
                NSWindowStyleMaskBorderless,
            )
            from Foundation import NSMakeRect

            w, h = HIDDEN_SIZE
            # Far off every screen, transparent and unclickable: it exists so
            # the browsers have a window, never so anyone sees it.
            win = NSWindow.alloc().initWithContentRect_styleMask_backing_defer_(
                NSMakeRect(-30000, -30000, w, h), NSWindowStyleMaskBorderless,
                NSBackingStoreBuffered, False)
            win.setReleasedWhenClosed_(False)
            win.setExcludedFromWindowsMenu_(True)
            win.setIgnoresMouseEvents_(True)
            win.setAlphaValue_(0.0)
            win.setHasShadow_(False)
            win.setContentView_(NSView.alloc().initWithFrame_(NSMakeRect(0, 0, w, h)))
            win.orderFrontRegardless()
            self._hidden = win
        return self._hidden.contentView()

    @staticmethod
    def parent_for(window_key):
        ns = getattr(window_key, "ns", None)
        return ns.contentView() if ns is not None else None

    @staticmethod
    def parent_geometry(parent):
        return float(parent.frame().size.height), bool(parent.isFlipped())

    @staticmethod
    def move(view, parent, frame, mask):
        from AppKit import NSWindowAbove
        from Foundation import NSMakeRect

        view.setAutoresizingMask_(mask)
        view.setFrame_(NSMakeRect(*frame))
        # Above every sibling: in a shell window the parent is the shell's own
        # view, whose only other subview is its page's browser view.
        parent.addSubview_positioned_relativeTo_(view, NSWindowAbove, None)

    @staticmethod
    def set_frame(view, frame):
        from Foundation import NSMakeRect

        view.setFrame_(NSMakeRect(*frame))

    @staticmethod
    def remove(view):
        view.removeFromSuperview()

    @staticmethod
    def load(view, url):
        from Foundation import NSURL, NSURLRequest

        nsurl = NSURL.URLWithString_(url)
        if nsurl is None:
            log.warning("browser tab: not a URL the view can load: %s", safe_url(url))
            return
        view.loadRequest_(NSURLRequest.requestWithURL_(nsurl))

    @staticmethod
    def reload(view):
        view.reload()

    @staticmethod
    def go_back(view):
        view.goBack()

    @staticmethod
    def go_forward(view):
        view.goForward()

    @staticmethod
    def stop(view):
        view.stopLoading()

    def call_devtools(self, view, method, params_json, handler):
        if not self._metadata:
            from fused_render.canvas_layout_shot_mac import _register_metadata

            _register_metadata()  # the block argument (one registration per process)
            self._metadata = True
        view.callDevToolsMethod_paramsJSON_completionHandler_(method, params_json, handler)

    @staticmethod
    def close_view(view):
        view.closeBrowser()


# ---- install, and what the window layer calls --------------------------------------

_installed: dict = {}   # "host": MacTabHost


def install() -> MacTabHost:
    """Install the host (once; `chromium.mac` calls this when the engine and its
    tab rules are up). Also seals, off the main thread, any encrypted profile a
    previous run left plaintext (a crash with tabs open, a timed-out seal)."""
    h = _installed.get("host")
    if h is not None:
        return h
    h = _installed["host"] = MacTabHost()
    set_host(h)
    log.info("browser tabs: engine host installed")

    def seal_left_overs():
        try:
            from fused_render.browser_tabs import profiles

            n = profiles.seal_pending()
            if n:
                log.info("browser tabs: sealed %d profile(s) left open by an earlier run", n)
        except Exception:  # noqa: BLE001
            log.warning("browser tabs: sealing left-over profiles failed", exc_info=True)

    threading.Thread(target=seal_left_overs, name="browser-tabs-seal-pending", daemon=True).start()
    return h


def uninstall() -> None:
    """Quit (main thread, before the engine shuts down): close every tab view
    and put `NullHost` back, so a late server call is refused, not queued."""
    h = _installed.pop("host", None)
    if h is None:
        return
    if get_host() is h:
        set_host(None)
    h.shutdown()


def place_from_window(window, placement, known=None) -> None:
    """A ``browser:`` message from `window`'s top document
    (`window_policy.workspace_message` → `("browser", placement)`). Only a
    workspace host may show a tab, a tab the registry does not know is
    ignored, and a hide is always honoured. Main thread; never raises."""
    try:
        tab_id, rect = placement["id"], placement["rect"]
        host = get_host()
        if not host.usable()[0]:
            return
        if rect is not None and not getattr(window, "workspace_host", False):
            return
        if known is None:
            from fused_render.browser_tabs import tabs

            known = tabs.get
        if known(tab_id) is None:
            return
        host.place(tab_id, window, rect)
    except Exception:  # noqa: BLE001 — a bad message must not hurt the window
        log.debug("browser tab placement failed", exc_info=True)


def window_gone(window) -> None:
    """`window` is closing, or its page booted again (its old host page and
    the rects it reported are gone): its tab views go back to the hidden
    window. Main thread; never raises; a no-op without the engine host."""
    try:
        fn = getattr(get_host(), "window_gone", None)
        if fn is not None:
            fn(window)
    except Exception:  # noqa: BLE001
        log.debug("moving browser tabs out of a window failed", exc_info=True)
