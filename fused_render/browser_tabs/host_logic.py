"""The decisions of the macOS tab host (`mac_host.MacTabHost`), with no AppKit.

`mac_host` keeps one `FRChromiumView` per browser tab alive in a hidden
window and moves it over a workspace window when the tab's page shows it. The
AppKit calls are a thin adapter (`mac_host._AppKitOps`); everything that
decides something is here, takes the views and windows as plain objects, and
runs under pytest on every OS:

* `frame_for_rect` / `autoresize_mask`: the page's CSS rect (from the window
  content's top-left) as an AppKit frame in the parent view, flipped or not;
* `OnceCallback`: a CDP reply reaches its caller exactly once, never raising
  into the engine;
* `decode_result` / `decode_error` / `decode_event`: the engine's JSON text as
  the dicts and messages `CefTransport` expects;
* `view_state` / `StateTracker`: the view's KVO properties as the registry's
  state dict, only what changed, without the `about:blank` every tab view
  starts on;
* `tab_context_menu_title`: the right-click menu for web content;
* `ReleaseProbe`: the engine's "this profile is no longer in use" answer plus
  a grace for its file handles, as `profiles.release`'s `files_released`;
* `TabCore`: the per-tab state machine (hidden / placed / closing), owned by
  the main thread, driving an `ops` adapter.

Threading: `TabCore` is main-thread only (its caller, `MacTabHost`, hops
there). The sinks it calls are the registry's and the transports', which
never block.
"""
from __future__ import annotations

import json
import logging
import threading
import time
from urllib.parse import urlsplit

log = logging.getLogger(__name__)

BLANK = "about:blank"

#: The view's KVO-compliant properties a tab follows (FRChromiumView.h; the
#: last three are synthesized properties the client sets, so they notify).
KVO_KEYS = ("URL", "title", "isLoading", "canGoBack", "canGoForward")

#: The size a tab's view has while no window shows it: what an agent's
#: screenshot of a background tab gets (the bots' viewport).
HIDDEN_SIZE = (1280, 800)

#: AppKit's NSAutoresizingMaskOptions bits used here.
NS_VIEW_MIN_Y_MARGIN = 8
NS_VIEW_MAX_Y_MARGIN = 32

#: The engine's answer to a DevTools call made before its browser exists
#: (FRChromiumView.h). A tab's first call can race the asynchronous browser
#: creation, so such a call is retried for a while instead of failing.
NO_BROWSER = "no browser"
NO_BROWSER_RETRY_S = 0.1
NO_BROWSER_WAIT_S = 10.0

CLOSED = "the browser tab is closed"
UNKNOWN = "no such browser tab"
DETACHED = "devtools agent detached"


# ---- geometry -----------------------------------------------------------------

def frame_for_rect(rect: dict, parent_height: float, flipped: bool) -> tuple[int, int, int, int]:
    """`rect` ({x, y, w, h}, CSS px from the top-left of a parent view that the
    page fills) as `(x, y, w, h)` in that parent's own coordinates: as is for a
    flipped parent (FRChromiumView is), mirrored vertically otherwise (AppKit's
    default origin is the bottom-left)."""
    x, y, w, h = (int(rect[k]) for k in ("x", "y", "w", "h"))
    if flipped:
        return x, y, w, h
    return x, int(parent_height) - y - h, w, h


def autoresize_mask(flipped: bool) -> int:
    """Keep the view's distance from the parent's TOP edge while the window
    resizes, until the page reports the new rect (a frame later): a flexible
    bottom margin, which is MaxY in a flipped parent and MinY otherwise."""
    return NS_VIEW_MAX_Y_MARGIN if flipped else NS_VIEW_MIN_Y_MARGIN


# ---- the engine's answers -------------------------------------------------------

class OnceCallback:
    """`on_result(result, error)` called at most once, whatever calls it how
    often (the engine's reply, a teardown, a detach); an exception inside it
    is logged, never raised (it would run inside the engine's callback, and
    an exception there ends the app)."""

    __slots__ = ("_fn", "_lock", "_done")

    def __init__(self, fn):
        self._fn = fn
        self._lock = threading.Lock()
        self._done = False

    @property
    def done(self) -> bool:
        return self._done

    def __call__(self, result, error) -> bool:
        with self._lock:
            if self._done:
                return False
            self._done = True
        try:
            self._fn(result, error)
        except Exception:  # noqa: BLE001
            log.exception("a browser tab's CDP reply handler failed")
        return True


def decode_error(error) -> str:
    """The engine's error as the protocol's message: it hands over the error
    object as JSON text (`{"code": -32000, "message": "No node with given
    id"}`), or a plain sentence ("no browser", "browser closed")."""
    text = str(error)
    try:
        obj = json.loads(text)
    except (TypeError, ValueError):
        return text
    if isinstance(obj, dict) and isinstance(obj.get("message"), str) and obj["message"]:
        return obj["message"]
    return text


def decode_result(result_json, error) -> tuple[dict | None, str | None]:
    """`(result, None)` or `(None, message)` from the engine's
    `(resultJSON, error)`."""
    if error is not None:
        return None, decode_error(error)
    try:
        obj = json.loads(str(result_json)) if result_json is not None else {}
    except ValueError:
        return None, "the browser answered something that is not JSON"
    return (obj if isinstance(obj, dict) else {}), None


def decode_event(method, params_json) -> tuple[str, dict] | None:
    """`(method, params)` of one DevTools event, None when it is not one."""
    if not method:
        return None
    try:
        params = json.loads(str(params_json)) if params_json else {}
    except ValueError:
        return None
    return str(method), (params if isinstance(params, dict) else {})


# ---- state ----------------------------------------------------------------------

def view_state(view) -> dict:
    """The registry's state dict from the view's properties."""
    u = view.URL()
    return {
        "url": str(u.absoluteString()) if u is not None else "",
        "title": str(view.title() or ""),
        "loading": bool(view.isLoading()),
        "can_back": bool(view.canGoBack()),
        "can_forward": bool(view.canGoForward()),
    }


class StateTracker:
    """What to tell the registry about one tab: only the fields that changed
    since the last report. A tab view starts on `about:blank` and loads its
    first URL a moment later (after its user-agent override), so until the
    view has shown anything else, `about:blank` (and an empty url) is not
    reported over the url the tab was opened on."""

    def __init__(self, first_url: str):
        self.last: dict = {}
        self.hide_blank = (first_url or BLANK) != BLANK

    def diff(self, state: dict) -> dict:
        state = dict(state)
        url = state.get("url")
        if self.hide_blank:
            if url in (BLANK, ""):
                state.pop("url", None)
                # The blank page's title is its url or nothing: not news either.
                if state.get("title") in (BLANK, ""):
                    state.pop("title", None)
            elif url is not None:
                self.hide_blank = False
        out = {k: v for k, v in state.items() if self.last.get(k, object()) != v}
        self.last.update(out)
        return out


# ---- the right-click menu -------------------------------------------------------

_NEW_TAB_ITEMS = {
    "WKMenuItemIdentifierOpenLinkInNewWindow": ("link", "Open Link in New Tab"),
    "WKMenuItemIdentifierOpenImageInNewWindow": ("image", "Open Image in New Tab"),
    "WKMenuItemIdentifierOpenMediaInNewWindow": ("media", "Open Media in New Tab"),
}


def tab_context_menu_title(identifier, *, link_url=None, image_url=None, media_url=None,
                           proposed: str = "") -> str | None:
    """The title to show for one item of a tab's right-click menu, None to
    drop it. "Open … in New Window" opens a new TAB in the same profile (the
    view hands the URL to `chromiumView:didRequestPopupWithURL:`), so it says
    so; for anything but http(s) (a `blob:` or `data:` image) it would do
    nothing and is dropped. Every other item stays as proposed (the shell's
    mapping, `window_policy.context_menu_item`, is about the app's own pages
    and says "in Browser", which is wrong here)."""
    entry = _NEW_TAB_ITEMS.get(str(identifier or ""))
    if entry is None:
        return proposed
    which, title = entry
    url = {"link": link_url, "image": image_url, "media": media_url}[which]
    try:
        scheme = urlsplit(url or "").scheme.lower()
    except ValueError:
        scheme = ""
    return title if scheme in ("http", "https") else None


# ---- sealing: has the engine let go of a profile? --------------------------------

class ReleaseProbe:
    """`files_released()` for `profiles.release`: the engine's own answer
    (`-[FRChromiumEngine isProfileInUse:]` NO: no live view holds the
    profile's request context), then `grace_s` for CEF to close the folder's
    files (about 0.3 s in the spike). `in_use()` raising or answering None
    counts as still in use."""

    def __init__(self, in_use, grace_s: float = 0.5, clock=time.monotonic):
        self._in_use = in_use
        self._grace = grace_s
        self._clock = clock
        self._free_since = None

    def __call__(self) -> bool:
        try:
            busy = self._in_use()
        except Exception:  # noqa: BLE001
            log.warning("asking the engine whether a profile is in use failed", exc_info=True)
            busy = None
        if busy is None or busy:
            self._free_since = None
            return False
        now = self._clock()
        if self._free_since is None:
            self._free_since = now
        return now - self._free_since >= self._grace


# ---- the per-tab state machine ----------------------------------------------------

HIDDEN, PLACED, CLOSING = "hidden", "placed", "closing"


class _Tab:
    __slots__ = ("tab_id", "view", "delegate", "state", "window", "rect", "parent", "pending",
                 "next_id", "tracker", "url", "crash_reloaded", "flush_queued", "created_at")

    def __init__(self, tab_id, view, delegate, url, now):
        self.tab_id = tab_id
        self.view = view
        self.delegate = delegate
        self.state = HIDDEN
        self.window = None        # the window key it is placed in (PLACED)
        self.rect = None          # the CSS rect it was placed at (PLACED)
        self.parent = None        # the view it sits in
        self.pending: dict[int, OnceCallback] = {}
        self.next_id = 0
        self.tracker = StateTracker(url)
        self.url = url
        self.crash_reloaded = False
        self.flush_queued = False
        self.created_at = now


class TabCore:
    """Every tab view of the process, main thread only. `ops` is the AppKit
    adapter (`mac_host._AppKitOps`; a fake in the tests):

        make_view(cache_path, downloads_dir) -> view | None
        make_delegate(core, tab_id) -> delegate
        attach(view, delegate) / detach(view, delegate)   # delegate + KVO
        hidden_parent() -> parent ; parent_for(window_key) -> parent | None
        parent_geometry(parent) -> (height, flipped)
        move(view, parent, frame, mask) ; set_frame(view, frame) ; remove(view)
        load(view, url) ; reload(view) ; go_back(view) ; go_forward(view) ; stop(view)
        call_devtools(view, method, params_json, handler(result_json, error))
        close_view(view)

    `later(fn)` runs fn on a later main-thread turn; `later_after(seconds,
    fn)` after a delay. The sinks may be set from any thread."""

    def __init__(self, ops, later, later_after=None, clock=time.monotonic):
        self.ops = ops
        self.later = later
        self.later_after = later_after or (lambda _s, fn: later(fn))
        self.clock = clock
        self.tabs: dict[str, _Tab] = {}
        # Where the page wants a tab whose view does not exist yet (a restored
        # tab's page reports its rect before the view is re-created; the host
        # page sends a rect only when it changes, so it is kept until then).
        self.wanted: dict[str, tuple[object, dict]] = {}
        self._sink_lock = threading.Lock()
        self._state_sink = None
        self._event_sinks: dict = {}

    # -- sinks (any thread) ---------------------------------------------------
    def set_state_sink(self, sink) -> None:
        with self._sink_lock:
            self._state_sink = sink

    def set_event_sink(self, tab_id: str, sink) -> None:
        with self._sink_lock:
            if sink is None:
                self._event_sinks.pop(tab_id, None)
            else:
                self._event_sinks[tab_id] = sink

    def _emit_state(self, tab_id: str, d: dict) -> None:
        with self._sink_lock:
            sink = self._state_sink
        if sink is None or not d:
            return
        try:
            sink(tab_id, d)
        except Exception:  # noqa: BLE001
            log.exception("browser tab state sink failed")

    def _emit_event(self, tab_id: str, method: str, params: dict) -> None:
        with self._sink_lock:
            sink = self._event_sinks.get(tab_id)
        if sink is None:
            return
        try:
            sink(method, params)
        except Exception:  # noqa: BLE001
            log.exception("browser tab event sink failed")

    # -- lifecycle --------------------------------------------------------------
    def _live(self, tab_id) -> _Tab | None:
        t = self.tabs.get(tab_id)
        return t if t is not None and t.state != CLOSING else None

    def create(self, tab_id: str, cache_path: str, url: str, downloads_dir: str) -> None:
        old = self.tabs.get(tab_id)
        if old is not None:
            log.warning("browser tab %s: created again; the old view closes", tab_id)
            self._teardown(old)
        try:
            view = self.ops.make_view(cache_path, downloads_dir)
        except Exception:  # noqa: BLE001
            log.exception("browser tab %s: making its view failed", tab_id)
            view = None
        if view is None:
            # The engine refused the profile folder (not a direct child of its
            # root, "Default", …) or could not make a view.
            log.warning("browser tab %s: no view for profile folder %s", tab_id, cache_path)
            self._emit_state(tab_id, {"closed": True})
            return
        t = _Tab(tab_id, view, None, url or BLANK, self.clock())
        self.tabs[tab_id] = t
        try:
            t.delegate = self.ops.make_delegate(self, tab_id)
            self.ops.attach(view, t.delegate)
            self._to_hidden(t)
            self.ops.load(view, url or BLANK)
        except Exception:  # noqa: BLE001
            log.exception("browser tab %s: setting up its view failed", tab_id)
            self._teardown(t)
            self._emit_state(tab_id, {"closed": True})
            return
        want = self.wanted.pop(tab_id, None)
        if want is not None:
            self.place(tab_id, *want)

    def close(self, tab_id: str) -> None:
        """The registry closed the tab: the view goes, nothing is reported."""
        self.wanted.pop(tab_id, None)
        t = self.tabs.get(tab_id)
        if t is not None:
            self._teardown(t)

    def _close_by_engine(self, t: _Tab) -> None:
        """The view is done on its own (window.close(), a renderer that died
        twice): the registry is told, then the view goes."""
        if t.state == CLOSING:
            return
        self._emit_state(t.tab_id, {"closed": True})
        self._teardown(t)

    def _teardown(self, t: _Tab) -> None:
        if t.state == CLOSING:
            return
        t.state = CLOSING
        self._fail_pending(t, CLOSED)
        view, delegate = t.view, t.delegate
        for step in (lambda: self.ops.detach(view, delegate) if delegate is not None else None,
                     lambda: self.ops.close_view(view)):
            try:
                step()
            except Exception:  # noqa: BLE001 — the view goes regardless
                log.debug("browser tab %s: teardown step failed", t.tab_id, exc_info=True)

        def drop():
            # A later turn: the engine may still be inside a call into this view.
            try:
                self.ops.remove(view)
            except Exception:  # noqa: BLE001
                log.debug("browser tab %s: removing its view failed", t.tab_id, exc_info=True)
            if self.tabs.get(t.tab_id) is t:
                del self.tabs[t.tab_id]
            t.view = t.delegate = t.parent = t.window = None

        self.later(drop)

    def shutdown(self) -> None:
        """Quit, before the engine shuts down: every view closes. The registry
        is NOT told (its records outlive the process and reopen next time)."""
        self.wanted.clear()
        for t in list(self.tabs.values()):
            self._teardown(t)

    @staticmethod
    def _fail_pending(t: _Tab, error: str) -> None:
        pending, t.pending = t.pending, {}
        for cb in pending.values():
            cb(None, error)

    # -- CDP --------------------------------------------------------------------
    def send(self, tab_id: str, method: str, params, cb: OnceCallback) -> None:
        t = self.tabs.get(tab_id)
        if t is None:
            cb(None, UNKNOWN)
            return
        if t.state == CLOSING:
            cb(None, CLOSED)
            return
        try:
            params_json = json.dumps(params or {})
        except (TypeError, ValueError) as e:
            cb(None, f"bad params: {e}")
            return
        t.next_id += 1
        mid = t.next_id
        t.pending[mid] = cb
        self._dispatch(t, mid, method, params_json, self.clock() + NO_BROWSER_WAIT_S)

    def _dispatch(self, t: _Tab, mid: int, method: str, params_json: str, give_up_at: float) -> None:
        if t.state == CLOSING or mid not in t.pending:
            return

        def handler(result_json, error):
            try:
                if (error is not None and str(error) == NO_BROWSER and t.state != CLOSING
                        and self.clock() < give_up_at):
                    # The browser is still being created: ask again shortly.
                    self.later_after(NO_BROWSER_RETRY_S,
                                     lambda: self._dispatch(t, mid, method, params_json, give_up_at))
                    return
                cb = t.pending.pop(mid, None)
                if cb is None:
                    return  # failed already (teardown)
                cb(*decode_result(result_json, error))
            except Exception:  # noqa: BLE001 — never into the engine
                log.exception("browser tab %s: handling a CDP reply failed", t.tab_id)

        try:
            self.ops.call_devtools(t.view, method, params_json, handler)
        except Exception as e:  # noqa: BLE001
            cb = t.pending.pop(mid, None)
            if cb is not None:
                cb(None, f"the engine refused the call ({e})")

    # -- navigation ---------------------------------------------------------------
    def navigate(self, tab_id: str, url: str) -> None:
        t = self._live(tab_id)
        if t is not None:
            self.ops.load(t.view, url)

    def back(self, tab_id: str) -> None:
        t = self._live(tab_id)
        if t is not None:
            self.ops.go_back(t.view)

    def forward(self, tab_id: str) -> None:
        t = self._live(tab_id)
        if t is not None:
            self.ops.go_forward(t.view)

    def reload(self, tab_id: str) -> None:
        t = self._live(tab_id)
        if t is not None:
            self.ops.reload(t.view)

    def stop(self, tab_id: str) -> None:
        t = self._live(tab_id)
        if t is not None:
            self.ops.stop(t.view)

    # -- placement ------------------------------------------------------------------
    def place(self, tab_id: str, window_key, rect: dict | None) -> None:
        t = self.tabs.get(tab_id)
        if t is None:
            if rect is None:
                self.wanted.pop(tab_id, None)
            else:
                self.wanted[tab_id] = (window_key, dict(rect))
            return
        if t.state == CLOSING:
            return
        if rect is None:
            self._to_hidden(t)
            return
        parent = self.ops.parent_for(window_key) if window_key is not None else None
        if parent is None:
            self._to_hidden(t)
            return
        height, flipped = self.ops.parent_geometry(parent)
        frame = frame_for_rect(rect, height, flipped)
        if t.state == PLACED and t.parent is parent:
            self.ops.set_frame(t.view, frame)
        else:
            self.ops.move(t.view, parent, frame, autoresize_mask(flipped))
        if t.state == CLOSING:
            return  # a resize can run the engine's queued work, a close included
        t.state, t.window, t.rect, t.parent = PLACED, window_key, dict(rect), parent

    def _to_hidden(self, t: _Tab) -> None:
        parent = self.ops.hidden_parent()
        if t.parent is parent and t.state == HIDDEN:
            return
        w, h = (t.rect["w"], t.rect["h"]) if t.rect else HIDDEN_SIZE
        height, flipped = self.ops.parent_geometry(parent)
        frame = frame_for_rect({"x": 0, "y": 0, "w": w, "h": h}, height, flipped)
        self.ops.move(t.view, parent, frame, 0)
        if t.state != CLOSING:
            t.state, t.window, t.parent = HIDDEN, None, parent

    def window_gone(self, window_key) -> None:
        """`window_key`'s window is closing, or its page started over: every
        tab view in it goes back to the hidden window (alive), and nothing is
        kept waiting for it. Main thread, synchronously (the window's content
        is torn down right after)."""
        for tab_id, (key, _rect) in list(self.wanted.items()):
            if key is window_key:
                del self.wanted[tab_id]
        for t in list(self.tabs.values()):
            if t.state == PLACED and t.window is window_key:
                try:
                    self._to_hidden(t)
                except Exception:  # noqa: BLE001
                    log.exception("browser tab %s: moving it out of a closing window failed", t.tab_id)

    def is_shown(self, tab_id: str) -> bool:
        t = self._live(tab_id)
        return t is not None and t.state == PLACED

    def placed_in(self, window_key) -> list[str]:
        return [t.tab_id for t in self.tabs.values() if t.state == PLACED and t.window is window_key]

    # -- what the view's delegate reports (main thread, a later turn than CEF's) --
    def on_view_changed(self, tab_id: str) -> None:
        """A KVO notification: coalesced, read and reported on a later turn
        (KVO fires inside CEF's own callbacks)."""
        t = self._live(tab_id)
        if t is None or t.flush_queued:
            return
        t.flush_queued = True
        self.later(lambda: self._flush(t))

    def _flush(self, t: _Tab) -> None:
        t.flush_queued = False
        if t.state == CLOSING or t.view is None:
            return
        try:
            d = t.tracker.diff(view_state(t.view))
        except Exception:  # noqa: BLE001
            log.exception("browser tab %s: reading its view failed", t.tab_id)
            return
        self._emit_state(t.tab_id, d)

    def on_event(self, tab_id: str, method, params_json) -> None:
        if self._live(tab_id) is None:
            return
        ev = decode_event(method, params_json)
        if ev is not None:
            self._emit_event(tab_id, *ev)

    def on_detach(self, tab_id: str) -> None:
        """The page's DevTools agent detached. The engine already answered every
        waiting call with "devtools agent detached"; the domains a transport
        enabled are off now. A transport connects per action and enables Page
        and Runtime each time, so the next action works; one still running is
        told with the protocol's own event, `Inspector.detached`."""
        t = self._live(tab_id)
        if t is None:
            return
        log.info("browser tab %s: devtools agent detached", tab_id)
        self._emit_event(tab_id, "Inspector.detached", {"reason": DETACHED})

    def on_popup(self, tab_id: str, url, user_gesture: bool) -> None:
        if self._live(tab_id) is None or not url:
            return
        if not user_gesture:
            # What a browser's popup blocker refuses: a script's own window.open.
            log.info("browser tab %s: popup without a user gesture dropped (%s)", tab_id, str(url)[:200])
            return
        self._emit_state(tab_id, {"popup_url": str(url)})

    def on_close_request(self, tab_id: str) -> None:
        t = self._live(tab_id)
        if t is not None:
            log.info("browser tab %s: the page closed itself", tab_id)
            self._close_by_engine(t)

    def on_crash(self, tab_id: str) -> None:
        """The renderer died: reloaded once (the shell windows' rule), closed
        the second time."""
        t = self._live(tab_id)
        if t is None:
            return
        if t.crash_reloaded:
            log.warning("browser tab %s: renderer died again; closing the tab", tab_id)
            self._close_by_engine(t)
            return
        t.crash_reloaded = True
        try:
            u = t.view.URL()
            url = str(u.absoluteString()) if u is not None else ""
        except Exception:  # noqa: BLE001
            url = ""
        url = url or t.url
        log.warning("browser tab %s: renderer died; loading %s once", tab_id, url[:200])
        self._fail_pending(t, "the page's renderer stopped")
        try:
            self.ops.load(t.view, url)
        except Exception:  # noqa: BLE001
            log.exception("browser tab %s: reload after a crash failed", tab_id)
            self._close_by_engine(t)
            return
        self.on_view_changed(tab_id)

    def on_nav_failed(self, tab_id: str, code, url, description) -> None:
        if self._live(tab_id) is None:
            return
        log.info("browser tab %s: navigation failed (%s) %s: %s", tab_id, code, str(url or "")[:200],
                 description)
        self.on_view_changed(tab_id)

    def may_open_panel(self, tab_id: str) -> bool:
        """A file picker only for a tab the user can see: a background tab (an
        agent's) must not pop a modal panel over whatever the user is doing."""
        return self.is_shown(tab_id)
