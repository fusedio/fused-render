"""`CefTransport`: the bots' `WS` interface over CDP sent in-process through
the engine's view of one browser tab (no debugging port, D1693).

The page actions (`bots.browser.PageActions`) need an object that behaves like
`bots.browser.WS`: `call` returns a command's result or raises
`RuntimeError("<method>: <message>")` on a protocol error and `socket.timeout`
at its deadline (`_settle_dialog` catches exactly that); `notify` sends and
forgets; `call_many` pipelines; `mark` / `wait_loaded` settle navigations from
the events seen; `dialog` / `dialog_seen` follow `Page.javascriptDialog*`.

Here there is no socket. A command goes to `host.send(tab_id, …, on_result)`
and its reply comes back on whatever thread the engine answers on; events come
the same way through the tab's event sink. Both land under one Condition, and
every wait is a bounded `Condition.wait`. A reply that lands after its call gave
up is dropped (its slot is gone). `close()` detaches the event sink and fails
every pending call, so nothing waits on a tab that went away.

The event bookkeeping (`_note`, `mark`, the settle rule) is the same code `WS`
runs: `bots.browser.CdpEvents` and `NavSettle`.
"""
from __future__ import annotations

import logging
import socket
import threading
import time

from fused_render.bots.browser import _NAV_EVENTS, DIALOG_GRACE_S, CdpEvents, NavSettle

log = logging.getLogger(__name__)

CLOSED = "the tab's connection is closed"
DETACHED_EVENT = "Inspector.detached"


class _Slot:
    __slots__ = ("method", "done", "result", "error")

    def __init__(self, method):
        self.method = method
        self.done = False
        self.result = None
        self.error = None


class CefTransport(CdpEvents):
    def __init__(self, host, tab_id, timeout=30):
        self.host = host
        self.tab_id = tab_id
        self.timeout = timeout
        self.dialog = None       # Page.javascriptDialogOpening params while one is open
        self.dialog_seen = None  # the last one that opened on this connection, kept past its close
        self.dom_enabled = False
        self.events = []         # navigation events (CdpEvents._note), read by wait_loaded
        self.main_frame = ""     # the top frame's id; set by whoever connects (Page.getFrameTree)
        self._cv = threading.Condition()
        self._id = 0
        self._pending: dict[int, _Slot] = {}
        self._nav_seen = 0       # navigation events noted so far: wait_loaded's cursor (events is trimmed)
        self._closed = False
        # The page's DevTools agent detached (`Inspector.detached`): the domains
        # this connection enabled are off. Waits stop at once; the next call
        # enables them again first (`_reenable`).
        self._detached = False
        self._enabled: list[str] = []   # domains enabled on this connection, in order
        host.set_event_sink(tab_id, self._on_event)

    # -- engine callbacks (any thread; never raise into the engine) ----------
    def _on_event(self, method, params):
        try:
            with self._cv:
                if self._closed:
                    return
                if method == DETACHED_EVENT:
                    self._detached = True
                    self._cv.notify_all()
                    return
                self._note({"method": method, "params": params or {}})
                if method in _NAV_EVENTS:
                    self._nav_seen += 1
                self._cv.notify_all()
        except Exception:  # noqa: BLE001
            log.exception("browser tab event handling failed")

    def _reply(self, mid, result, error):
        try:
            with self._cv:
                slot = self._pending.pop(mid, None)
                if slot is None:  # gave up already, or a notify(): dropped
                    return
                slot.result, slot.error, slot.done = result, error, True
                self._cv.notify_all()
        except Exception:  # noqa: BLE001
            log.exception("browser tab reply handling failed")

    # -- sending -------------------------------------------------------------
    def _send(self, method, params, want=True):
        with self._cv:
            if self._closed:
                raise RuntimeError(f"{method}: {CLOSED}")
            self._id += 1
            mid = self._id
            slot = _Slot(method) if want else None
            if want:
                self._pending[mid] = slot
        try:
            # Outside the lock: a host may answer synchronously, from inside send.
            self.host.send(self.tab_id, method, params, lambda r, e, mid=mid: self._reply(mid, r, e))
        except BaseException:
            with self._cv:
                self._pending.pop(mid, None)
            raise
        return mid, slot

    @staticmethod
    def _outcome(slot):
        if slot.error is not None:
            return RuntimeError(f"{slot.method}: {slot.error}")
        return slot.result if isinstance(slot.result, dict) else {}

    def _reenable(self) -> None:
        """After a detach: enable again, in order, every domain this connection had on (the page actions
        enable Page, Runtime and sometimes DOM once per connection and rely on their events)."""
        with self._cv:
            if not self._detached:
                return
            self._detached = False
            domains = list(self._enabled)
        for method in domains:
            try:
                self._call(method, {}, None)
            except (RuntimeError, OSError):
                log.debug("browser tab %s: re-enabling %s after a detach failed", self.tab_id, method,
                          exc_info=True)

    def notify(self, method, **params):
        """Send without waiting; the reply is dropped (pointer events)."""
        self._reenable()
        self._send(method, params, want=False)

    def call(self, method, _timeout=None, **params):
        """One command, its result. `_timeout` bounds this call alone. While a JS dialog is open the renderer
        withholds replies, so a call other than the one that closes it gives up after DIALOG_GRACE_S
        (socket.timeout), as `WS.call` does, and `_run` settles the dialog."""
        self._reenable()
        out = self._call(method, params, _timeout)
        if method.endswith(".enable") and method not in self._enabled:
            with self._cv:
                self._enabled.append(method)
        return out

    def _call(self, method, params, _timeout):
        base = _timeout or self.timeout
        mid, slot = self._send(method, params)
        t0 = time.monotonic()
        blocked_since = None
        with self._cv:
            try:
                while not slot.done:
                    now = time.monotonic()
                    if self.dialog and method != "Page.handleJavaScriptDialog":
                        blocked_since = blocked_since or now
                    else:
                        blocked_since = None
                    until = t0 + base
                    if blocked_since is not None:
                        until = min(until, blocked_since + DIALOG_GRACE_S)
                    left = until - now
                    if left <= 0:
                        raise socket.timeout(f"{method}: no reply within {base:g} s")
                    self._cv.wait(left)
            finally:
                self._pending.pop(mid, None)
        out = self._outcome(slot)
        if isinstance(out, Exception):
            raise out
        return out

    def call_many(self, calls, chunk=100):
        """Pipeline [(method, params)…]: one item per call, the result dict or a RuntimeError (never raises for
        a single failed command). A chunk not answered within `timeout` raises socket.timeout, as `WS` does
        when its socket times out."""
        self._reenable()
        out = []
        for i in range(0, len(calls), chunk):
            sent = [self._send(method, params) for method, params in calls[i:i + chunk]]
            until = time.monotonic() + self.timeout
            with self._cv:
                try:
                    while not all(slot.done for _, slot in sent):
                        left = until - time.monotonic()
                        if left <= 0:
                            raise socket.timeout(f"{len(sent)} commands: no reply within {self.timeout:g} s")
                        self._cv.wait(left)
                finally:
                    for mid, _ in sent:
                        self._pending.pop(mid, None)
            out += [self._outcome(slot) for _, slot in sent]
        return out

    # -- navigation ----------------------------------------------------------
    def mark(self):
        with self._cv:
            super().mark()

    def wait_loaded(self, timeout=15, grace=None, url=None):
        """`WS.wait_loaded`'s contract (see its docstring), reading pushed events instead of a socket."""
        settled = NavSettle(self.main_frame, url)
        t0 = time.monotonic()
        with self._cv:
            try:
                if self.dialog:
                    return False
                if any(settled(msg) for msg in list(self.events)):
                    return True
                seen = self._nav_seen
                while True:
                    until = t0 + timeout if settled.started or grace is None else min(t0 + timeout, t0 + grace)
                    left = until - time.monotonic()
                    if left <= 0 or self._closed or self._detached:
                        return False  # detached: no load event can come on this connection
                    self._cv.wait(left)
                    if self.dialog:
                        return False
                    fresh = self._nav_seen - seen
                    seen = self._nav_seen
                    if fresh and any(settled(msg) for msg in self.events[-fresh:]):
                        return True
            finally:
                self.events = []

    # -- teardown ------------------------------------------------------------
    def close(self):
        with self._cv:
            if self._closed:
                return
            self._closed = True
            for slot in self._pending.values():
                slot.error, slot.done = CLOSED, True
            self._pending.clear()
            self._cv.notify_all()
        try:
            self.host.set_event_sink(self.tab_id, None)
        except Exception:  # noqa: BLE001 — the host may be gone already (quit)
            pass
