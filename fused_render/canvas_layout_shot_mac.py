"""The canvas LAYOUT picture drawn inside the macOS app, not in a
headless Chrome (D1613).

`canvas_layout_shot` started one headless Google Chrome per picture. On
macOS that Chrome checks in with LaunchServices as a regular app for the
first ~15-150 ms before it hides itself, and that blip is enough for the
Dock to show a second Chrome icon and to keep it among the recent apps
afterwards: every `canvas_screenshot` with `what: "layout"` left one behind.

Inside the desktop app the picture needs no browser process of its own: the
app already runs an AppKit loop and a web engine, and draws the canvas view
in a hidden view of that engine — the engine its own windows get
(`chromium_windows_enabled`):

* Chromium (the app's CEF engine): an `FRChromiumView` in a window that is
  never on screen, driven over DevTools (`callDevToolsMethod:`) the way the
  headless Chrome is — the same engine and the same calls, so the same
  picture. Its helpers are the app's own processes, never a Dock app.
* WebKit: a `WKWebView` that is never put in a window, photographed with
  `takeSnapshot`. Its WebContent process is an XPC service. Also what a
  Chromium engine too old to answer `callDevToolsMethod:` gets.

Neither needs Chrome installed.

    usable() -> bool
    render(url, size, deadline) -> PNG bytes   # raises Failed(sentence)

`render` is called from a server thread. Every engine call is made on the
main thread (`AppHelper.callAfter`), as a small state machine that never
blocks it: load, ask the page whether it is drawn every `POLL_S` until it
says so, take the picture, tear the view down. The calling thread waits on
an event, bounded by the caller's deadline; a picture that outlives it is
abandoned and its view torn down on the next main-thread turn.

macOS only, and only in the app process: a `fused-render serve` has no
AppKit loop to run the machine on (`usable()` is False there and the
caller keeps the headless Chrome).
"""
from __future__ import annotations

import base64
import json
import sys
import threading
import time

from fused_render.canvas_layout_shot import _Failed

#: How often the page is asked whether it is drawn (the Chrome path's
#: `_POLL_S`).
POLL_S = 0.1
#: The page's own signal (templates/canvas/template.html), as in
#: `canvas_layout_shot.READY_ATTR`.
READY_JS = "document.documentElement.getAttribute('data-cv')"
#: Two frames, so what was just built is what is on the glass (the Chrome
#: path waits the same before its `Page.captureScreenshot`).
TWO_FRAMES_JS = "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))"
#: The selector a Chromium engine must answer to draw the picture: one built
#: before it (an older app's engine) is drawn on WebKit instead.
DEVTOOLS_SEL = b"callDevToolsMethod:paramsJSON:completionHandler:"

class _Stop(str):
    """A driver's answer to `ask` that ends the picture with this sentence
    (the browser closed, the page could not be loaded), where None is "not
    yet, ask again"."""


#: A picture that could not be taken; the message is the sentence. The
#: Chrome path's own, so `shot` answers both the same way.
Failed = _Failed

_metadata_done = False
_webkit_config = None


def usable() -> bool:
    """True in the macOS desktop app, whose AppKit loop is running: the one
    process that can host a web view for a server request. Any doubt is
    False (the caller then uses the headless Chrome)."""
    if sys.platform != "darwin":
        return False
    try:
        from fused_render.shell.prefs import is_desktop_app

        if not is_desktop_app():
            return False
        from AppKit import NSApp

        # Read, never made: `sharedApplication` would create an NSApp in a
        # process that has none (and with it a Dock icon of its own).
        app = NSApp()
        return app is not None and bool(app.isRunning())
    except Exception:  # noqa: BLE001 — no PyObjC, no AppKit: not usable
        return False


def _engine() -> str:
    """``"chromium"`` or ``"webkit"``: the engine a new app window gets
    (`mac_window.WindowManager.engine_for_new_window`'s rule), and Chromium
    only when its view answers `callDevToolsMethod:`. Main thread: the first
    `chromium.mac.available()` loads the framework. Any doubt is WebKit."""
    try:
        from fused_render import chromium
        from fused_render.shell.prefs import chromium_windows_enabled

        enabled = chromium_windows_enabled()
        state = chromium.status()["state"] if enabled else chromium.MISSING
        loadable = False
        if enabled and state == chromium.READY:
            from fused_render.chromium import mac as chromium_mac

            loadable = chromium_mac.available()
        if chromium.engine_for_new_window(enabled, state, loadable) != "chromium":
            return "webkit"
        import objc

        view_cls = objc.lookUpClass("FRChromiumView")
        return "chromium" if view_cls.instancesRespondToSelector_(DEVTOOLS_SEL) else "webkit"
    except Exception:  # noqa: BLE001 — the picture is never lost to the option
        return "webkit"


# ---- the two engines' views ------------------------------------------------
#
# Each driver: `open(url, size)`, `ask(js, done(value))` — the page's answer,
# None while there is none —, `picture(size, done(raw, error))`, `close()`,
# all on the main thread (every `done` runs on it); and `to_png(raw, size)`,
# which the CALLING thread runs: decoding and encoding a picture takes tens
# of milliseconds, a dropped frame or more on the main thread.

class _WebKit:
    def __init__(self):
        self.view = None

    def open(self, url: str, size: tuple) -> None:
        from Foundation import NSURL, NSMakeRect, NSURLRequest
        from WebKit import WKWebsiteDataStore, WKWebView, WKWebViewConfiguration

        global _webkit_config
        if _webkit_config is None:
            # One for every picture: a new data store per view costs ~100 ms
            # of the main thread. Non-persistent: nothing of the pictures'
            # pages is kept, nor shared with the app's own windows.
            _webkit_config = WKWebViewConfiguration.alloc().init()
            _webkit_config.setWebsiteDataStore_(WKWebsiteDataStore.nonPersistentDataStore())
        config = _webkit_config
        self.view = WKWebView.alloc().initWithFrame_configuration_(
            NSMakeRect(0, 0, size[0], size[1]), config)
        self.view.loadRequest_(NSURLRequest.requestWithURL_(NSURL.URLWithString_(url)))

    def ask(self, js: str, done) -> None:
        self.view.evaluateJavaScript_completionHandler_(js, lambda value, _err: done(value))

    def picture(self, size: tuple, done) -> None:
        from WebKit import WKSnapshotConfiguration

        config = WKSnapshotConfiguration.alloc().init()
        config.setSnapshotWidth_(size[0])

        def snapped(image, error):
            if image is None:
                done(None, "the picture could not be taken (%s)" % (error or "no image"))
                return
            done(image, None)
        self.view.takeSnapshotWithConfiguration_completionHandler_(config, snapped)

    @staticmethod
    def to_png(image, size: tuple) -> bytes:
        return _png_of(image, size)

    def close(self) -> None:
        view, self.view = self.view, None
        if view is not None:
            view.stopLoading()


class _Chromium:
    """A CEF view in a window that is never shown on screen (a CEF browser
    needs a window to live in), driven over DevTools. The page is sized by
    `Emulation.setDeviceMetricsOverride` at scale 1 — the headless Chrome's
    `--force-device-scale-factor=1` — so the picture is `size` pixels on any
    display; the view is created on about:blank and navigated after the
    override, so the page lays out at that size from its first frame."""

    def __init__(self):
        self.view = None
        self.window = None
        self.url = ""
        self.ready = False   # the override is in and the page navigated

    def open(self, url: str, size: tuple) -> None:
        from AppKit import NSBackingStoreBuffered, NSWindow, NSWindowStyleMaskBorderless
        from Foundation import NSURL, NSMakeRect, NSURLRequest

        from fused_render.chromium import mac as chromium_mac

        _register_metadata()
        w, h = size
        # Far off every screen, transparent and unclickable: it exists so the
        # browser has a window, never so anyone sees it.
        self.window = NSWindow.alloc().initWithContentRect_styleMask_backing_defer_(
            NSMakeRect(-30000, -30000, w, h), NSWindowStyleMaskBorderless,
            NSBackingStoreBuffered, False)
        self.window.setReleasedWhenClosed_(False)
        self.window.setExcludedFromWindowsMenu_(True)
        self.window.setIgnoresMouseEvents_(True)
        self.window.setAlphaValue_(0.0)
        self.window.setHasShadow_(False)
        self.view = chromium_mac.make_view(NSMakeRect(0, 0, w, h))
        self.window.setContentView_(self.view)
        self.window.orderFrontRegardless()
        self.url = url
        self.view.loadRequest_(NSURLRequest.requestWithURL_(NSURL.URLWithString_("about:blank")))

    def _send(self, method: str, params: dict | None, answered) -> None:
        """`answered(result_json, error)` for one DevTools method; "closed"
        at once once `close` ran. A reply can land after a deadline teardown
        and chain the next call, which must not reach a view that is gone
        (an exception inside the engine's callback would end the app)."""
        if self.view is None:
            answered(None, "closed")
            return
        self.view.callDevToolsMethod_paramsJSON_completionHandler_(
            method, json.dumps(params or {}), answered)

    def _call(self, method: str, params: dict | None, done) -> None:
        """`done(result_dict, error)` for one DevTools method."""
        def answered(result_json, error):
            if error is not None:
                done(None, str(error))
                return
            try:
                done(json.loads(result_json or "{}"), None)
            except ValueError:
                done(None, "the browser answered something that is not JSON")
        self._send(method, params, answered)

    def ask(self, js: str, done) -> None:
        if not self.ready:
            self._prepare(done)
            return

        def answered(result, error):
            if error is not None:
                done(_gone(error))
                return
            done((result.get("result") or {}).get("value"))
        self._call("Runtime.evaluate", {"expression": js, "returnByValue": True}, answered)

    def _prepare(self, not_yet) -> None:
        """Size the page and navigate it, once the browser exists (before
        that, every call answers "no browser" and the page is "not yet")."""
        if self.window is None:
            not_yet(None)
            return
        size = self.window.contentView().frame().size

        def overridden(_result, error):
            if error is not None:
                not_yet(_gone(error))
                return

            def navigated(result, error):
                if error is not None:
                    not_yet(_gone(error))
                    return
                # A load that failed (the server gone: `net::ERR_...`) is a
                # result with `errorText`, not a protocol error.
                if (result or {}).get("errorText"):
                    not_yet(_Stop("the canvas view could not be loaded (%s)" % result["errorText"]))
                    return
                self.ready = True
                not_yet(None)
            self._call("Page.navigate", {"url": self.url}, navigated)
        self._call("Emulation.setDeviceMetricsOverride", {
            "width": int(size.width), "height": int(size.height),
            "deviceScaleFactor": 1, "mobile": False}, overridden)

    def picture(self, size: tuple, done) -> None:
        def captured(result_json, error):
            if error is not None:
                done(None, "the picture could not be taken (%s)" % error)
                return
            done(result_json, None)

        def drawn(_result, error):
            if error is not None:
                # As the headless Chrome path: a failed wait is a failed
                # picture, never one of a page that may not have painted.
                done(None, "the picture could not be taken (%s)" % error)
                return
            # The answer is ~1 MB of JSON: parsed on the calling thread.
            self._send("Page.captureScreenshot", {"format": "png", "optimizeForSpeed": True}, captured)
        self._call("Runtime.evaluate", {"expression": TWO_FRAMES_JS, "awaitPromise": True}, drawn)

    @staticmethod
    def to_png(result_json, size: tuple) -> bytes:
        try:
            return base64.b64decode(json.loads(result_json or "{}").get("data") or "")
        except ValueError:
            return b""

    def close(self) -> None:
        view, self.view = self.view, None
        window, self.window = self.window, None
        if view is not None:
            view.closeBrowser()
        if window is not None:
            window.orderOut_(None)
            window.close()


def _gone(error) -> "_Stop | None":
    """A DevTools error as `ask`'s answer: None while the browser is still
    being made ("no browser"), so the poll asks again; anything else (the
    browser closed, the call refused) ends the picture."""
    if str(error) == "no browser":
        return None
    return _Stop("the browser stopped answering (%s)" % error)


def _register_metadata() -> None:
    """The block argument of `callDevToolsMethod:` (the framework is loaded
    by `objc.loadBundle`, with no bridge metadata of its own)."""
    global _metadata_done
    if _metadata_done:
        return
    import objc

    objc.registerMetaDataForSelector(b"FRChromiumView", DEVTOOLS_SEL, {
        "arguments": {4: {"callable": {
            "retval": {"type": b"v"},
            "arguments": {0: {"type": b"^v"}, 1: {"type": b"@"}, 2: {"type": b"@"}},
        }, "type": b"@?"}},
    })
    _metadata_done = True


# ---- the machine -----------------------------------------------------------

class _Shot:
    """One picture's state, owned by the main thread once started. The
    calling thread only reads `png` / `error` after `done` is set, and sets
    `abandoned` when it stops waiting."""

    def __init__(self, url: str, size: tuple, deadline: float):
        self.url = url
        self.size = size
        self.deadline = deadline
        self.done = threading.Event()
        self.abandoned = False
        self.raw = None         # the engine's picture, for `to_png`
        self.to_png = None      # the driver's converter, kept past `close`
        self.error: str | None = None
        self.engine = ""
        self.driver = None

    def start(self) -> None:
        if self.abandoned or time.monotonic() >= self.deadline:
            self.finish(error="drawing the layout took too long")
            return
        try:
            self.engine = _engine()
            if time.monotonic() >= self.deadline:   # loading the engine took it
                self.finish(error="drawing the layout took too long")
                return
            self.driver = _Chromium() if self.engine == "chromium" else _WebKit()
            self.to_png = self.driver.to_png
            self.driver.open(self.url, self.size)
        except Exception as exc:  # noqa: BLE001 — any failure is the sentence
            self.finish(error="the app could not start drawing (%s)" % exc)
            return
        # The deadline holds whatever the engine does: a reply that never
        # comes (a renderer gone, a snapshot never answered) must not keep
        # the hidden view alive.
        _call_later(max(0.0, self.deadline - time.monotonic()), self.expire)
        self.poll()

    def expire(self) -> None:
        self.finish(error="drawing the layout took too long")

    def poll(self) -> None:
        if self.done.is_set():
            return
        if self.abandoned or time.monotonic() >= self.deadline:
            self.finish(error="drawing the layout took too long")
            return
        try:
            self.driver.ask(READY_JS, self.answered)
        except Exception as exc:  # noqa: BLE001
            self.finish(error="the canvas view stopped answering (%s)" % exc)

    def answered(self, value) -> None:
        if self.done.is_set():
            return
        if isinstance(value, _Stop):
            self.finish(error=str(value))
        elif value == "failed":
            self.finish(error="the canvas view could not read this canvas")
        elif value == "ready":
            try:
                self.driver.picture(self.size, self.pictured)
            except Exception as exc:  # noqa: BLE001
                self.finish(error="the picture could not be taken (%s)" % exc)
        else:
            # Not drawn yet (or no document, or no browser, yet).
            _call_later(POLL_S, self.poll)

    def pictured(self, raw, error) -> None:
        if error is None and time.monotonic() >= self.deadline:
            # Taken, but late (the main thread was held): the caller's
            # budget is spent either way, so it is the timeout.
            self.finish(error="drawing the layout took too long")
            return
        self.finish(raw=raw, error=error)

    def finish(self, raw=None, error: str | None = None) -> None:
        if self.done.is_set():
            return
        self.raw, self.error = raw, error
        driver, self.driver = self.driver, None
        if driver is not None:
            try:
                driver.close()
            except Exception:  # noqa: BLE001 — the view is dropped regardless
                pass
        self.done.set()


def _png_of(image, size: tuple) -> bytes:
    """The NSImage as a PNG of exactly `size` pixels: a snapshot carries the
    display's scale (2x on Retina), the Chrome path's picture is at scale 1
    (`canvas_layout_shot.SIZE`), and the model's vision input wants it so."""
    from AppKit import (
        NSBitmapImageFileTypePNG,
        NSBitmapImageRep,
        NSCalibratedRGBColorSpace,
        NSCompositingOperationCopy,
        NSGraphicsContext,
        NSMakeRect,
    )

    w, h = int(size[0]), int(size[1])
    rep = NSBitmapImageRep.alloc().initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel_(
        None, w, h, 8, 4, True, False, NSCalibratedRGBColorSpace, 0, 0)
    rep.setSize_((w, h))
    ctx = NSGraphicsContext.graphicsContextWithBitmapImageRep_(rep)
    NSGraphicsContext.saveGraphicsState()
    try:
        NSGraphicsContext.setCurrentContext_(ctx)
        image.drawInRect_fromRect_operation_fraction_(
            NSMakeRect(0, 0, w, h), NSMakeRect(0, 0, 0, 0), NSCompositingOperationCopy, 1.0)
        ctx.flushGraphics()
    finally:
        NSGraphicsContext.restoreGraphicsState()
    data = rep.representationUsingType_properties_(NSBitmapImageFileTypePNG, {})
    if data is None:
        raise RuntimeError("no PNG data")
    return bytes(data)


def _call_after(fn) -> None:
    from PyObjCTools import AppHelper

    AppHelper.callAfter(fn)


def _call_later(delay: float, fn) -> None:
    from PyObjCTools import AppHelper

    AppHelper.callLater(delay, fn)


def render(url: str, size: tuple, deadline: float) -> bytes:
    """One picture of `url`, `size` CSS px at scale 1, done by `deadline`
    (a `time.monotonic()` instant). Server thread only: it waits for the main
    thread. Raises `Failed` with the sentence."""
    shot = _Shot(url, size, deadline)
    try:
        _call_after(shot.start)
    except Exception as exc:  # noqa: BLE001 — no main thread to hand it to
        raise Failed("the app could not start drawing (%s)" % exc) from None
    if not shot.done.wait(max(0.0, deadline - time.monotonic())):
        # Never past the caller's budget. The main thread never got to it
        # (busy, or the app quitting), or is still drawing: stop waiting;
        # the machine tears itself down when it runs.
        shot.abandoned = True
        try:
            _call_after(shot.expire)
        except Exception:  # noqa: BLE001
            pass
        raise Failed("drawing the layout took too long")
    if shot.error:
        raise Failed(shot.error)
    try:
        png = shot.to_png(shot.raw, size) if shot.raw is not None else b""
    except Exception as exc:  # noqa: BLE001
        raise Failed("the picture could not be encoded (%s)" % exc) from None
    if not png.startswith(b"\x89PNG"):
        raise Failed("the app did not hand back a picture")
    return png
