"""`FakeHost`: a scriptable `browser_tabs.host.TabHost` for tests (no engine).

    fake = FakeHost()
    host.set_host(fake)
    fake.reply("Runtime.evaluate", {"result": {"value": 2}})          # a fixed result
    fake.reply("Page.navigate", lambda tab, params: {...})            # computed (may call fake.emit)
    fake.reply("DOM.resolveNode", CdpError("No node with given id"))  # a protocol error
    fake.reply("Page.captureScreenshot", HOLD)                        # never answered until fake.answer(...)
    fake.emit(tab_id, "Page.loadEventFired", {})                      # a CDP event into the tab's sink
    fake.state(tab_id, url="https://a.test/", title="A")             # a state report into the registry
    fake.wait_for(lambda: fake.sent("Page.navigate"))                 # bounded wait on a condition

Unscripted CDP methods answer `{}`. `threaded = True` answers every command
from a fresh thread (as the engine's main thread would). Every host call is
recorded in `calls` as `(name, args)`; every CDP command in `cdp` as
`(tab_id, method, params)`. `views` holds the live views `create` made.
"""
from __future__ import annotations

import threading
import time

PID = "bp_0123456789ab"   # profile ids for tests
OTHER = "bp_ba9876543210"

HOLD = object()  # a reply that does not come until `answer()` releases it


class CdpError:
    def __init__(self, message: str):
        self.message = message


class FakeHost:
    def __init__(self, usable: bool = True, reason: str = ""):
        self.ok = usable
        self.reason = reason
        self.threaded = False
        self.replies: dict = {}
        self.calls: list = []
        self.cdp: list = []
        self.views: dict = {}          # tab_id -> {"cache_path", "url", "downloads_dir"}
        self.event_sinks: dict = {}
        self.state_sink = None
        self.held: list = []           # [(tab_id, method, params, on_result)] for HOLD replies
        self.create_error: Exception | None = None
        self._cv = threading.Condition()

    # -- scripting -------------------------------------------------------------
    def reply(self, method: str, value) -> None:
        """Script `method`'s reply: a dict, `CdpError(msg)`, `HOLD`, or `fn(tab_id, params)` returning one."""
        self.replies[method] = value

    def emit(self, tab_id: str, method: str, params: dict | None = None) -> None:
        sink = self.event_sinks.get(tab_id)
        if sink is not None:
            sink(method, params or {})

    def state(self, tab_id: str, **d) -> None:
        if self.state_sink is not None:
            self.state_sink(tab_id, d)

    def answer(self, method: str, result=None, error: str | None = None) -> int:
        """Release every held reply for `method` (late replies). Returns how many."""
        with self._cv:
            mine = [h for h in self.held if h[1] == method]
            self.held = [h for h in self.held if h[1] != method]
        for _tab, _m, _p, on_result in mine:
            on_result(None if error else (result if result is not None else {}), error)
        return len(mine)

    # -- inspection ------------------------------------------------------------
    def sent(self, method: str | None = None) -> list:
        with self._cv:
            return [c for c in self.cdp if method is None or c[1] == method]

    def called(self, name: str) -> list:
        with self._cv:
            return [args for n, args in self.calls if n == name]

    def wait_for(self, cond, timeout: float = 10.0):
        """Wait until `cond()` is truthy (re-checked whenever the fake records something), return its value;
        AssertionError after `timeout` (a liveness bound for the failing case only)."""
        deadline = time.monotonic() + timeout
        with self._cv:
            while True:
                v = cond()
                if v:
                    return v
                left = deadline - time.monotonic()
                if left <= 0:
                    raise AssertionError("FakeHost.wait_for: condition not met")
                self._cv.wait(min(left, 0.05))

    def _record(self, name, *args) -> None:
        with self._cv:
            self.calls.append((name, args))
            self._cv.notify_all()

    # -- TabHost -----------------------------------------------------------------
    def usable(self):
        return (self.ok, "" if self.ok else (self.reason or "no engine"))

    def create(self, tab_id, cache_path, url, downloads_dir):
        self._record("create", tab_id, cache_path, url, downloads_dir)
        if self.create_error is not None:
            raise self.create_error
        with self._cv:
            self.views[tab_id] = {"cache_path": cache_path, "url": url, "downloads_dir": downloads_dir}

    def close(self, tab_id):
        self._record("close", tab_id)
        with self._cv:
            self.views.pop(tab_id, None)

    def send(self, tab_id, method, params, on_result):
        with self._cv:
            self.cdp.append((tab_id, method, dict(params or {})))
            self._cv.notify_all()
        v = self.replies.get(method, {})
        if callable(v) and not isinstance(v, CdpError):
            v = v(tab_id, params or {})
        if v is HOLD:
            with self._cv:
                self.held.append((tab_id, method, params, on_result))
                self._cv.notify_all()
            return

        def deliver():
            if isinstance(v, CdpError):
                on_result(None, v.message)
            else:
                on_result(v if v is not None else {}, None)

        if self.threaded:
            threading.Thread(target=deliver, daemon=True).start()
        else:
            deliver()

    def set_event_sink(self, tab_id, sink):
        self._record("set_event_sink", tab_id, sink is not None)
        with self._cv:
            if sink is None:
                self.event_sinks.pop(tab_id, None)
            else:
                self.event_sinks[tab_id] = sink

    def set_state_sink(self, sink):
        self._record("set_state_sink", sink is not None)
        self.state_sink = sink

    def navigate(self, tab_id, url):
        self._record("navigate", tab_id, url)

    def back(self, tab_id):
        self._record("back", tab_id)

    def forward(self, tab_id):
        self._record("forward", tab_id)

    def reload(self, tab_id):
        self._record("reload", tab_id)

    def stop(self, tab_id):
        self._record("stop", tab_id)

    def place(self, tab_id, window_key, rect):
        self._record("place", tab_id, window_key, rect)


class FakeProfiles:
    """The slice of `browser_tabs.profiles` the tab registry uses (get / acquire / release / downloads_dir),
    recording acquire and release in `log`. Install with `monkeypatch.setattr(tabs, "profiles", fake)`.
    `release_gate`: an Event a release waits on (a release still waiting for file handles)."""

    def __init__(self, root, known=()):
        self.root = root
        self.known = set(known)
        self.log = []
        self.release_gate: threading.Event | None = None
        self._cv = threading.Condition()

    def get(self, pid):
        return {"id": pid} if pid in self.known else None

    def acquire(self, pid):
        with self._cv:
            self.log.append(("acquire", pid))
            self._cv.notify_all()
        return f"{self.root}/tab-{pid}"

    def release(self, pid, **_kw):
        if self.release_gate is not None:
            assert self.release_gate.wait(10)
        with self._cv:
            self.log.append(("release", pid))
            self._cv.notify_all()

    def downloads_dir(self, pid):
        return f"{self.root}/downloads/{pid}"

    def count(self, pid):
        with self._cv:
            return sum(1 if op == "acquire" else -1 for op, p in self.log if p == pid)
