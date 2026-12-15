"""The seam between the server and the engine that shows browser tabs.

The server never talks to CEF itself. Whatever process owns the engine (the
macOS app, where CEF is in-process with Python) installs a `TabHost` with
`set_host()`; everything else (`tabs`, `transport`, the routes) reaches the
engine only through `get_host()`. With no host installed (no desktop app, D1690), `NullHost` answers:
`usable()` says why there is no engine, every other method raises
`HostUnavailable`, and the routes turn that into a 409 the page can show.

Every host method may be called from any server thread; the host does its own
main-thread hopping. Callbacks a host makes (`on_result`, the event and state
sinks) may arrive on any thread, the engine's main thread included, so a
receiver must never block in them.
"""
from __future__ import annotations

import threading
from typing import Callable, Protocol

# Apple Silicon only: the Intel app ships no engine (D1689).
NO_ENGINE = "Browser tabs need the Fused Render desktop app on an Apple Silicon Mac"


class HostUnavailable(RuntimeError):
    """There is no engine to show or drive tabs (no desktop app, or it cannot
    serve the request). A RuntimeError so the page actions treat it like any
    other failed command."""


class TabHost(Protocol):
    def usable(self) -> tuple[bool, str]:
        """(True, "") when tabs can be created; (False, reason) otherwise."""

    def create(self, tab_id: str, cache_path: str, url: str, downloads_dir: str) -> None:
        """A new view for `tab_id`, in the request context whose cache folder is
        `cache_path`, loading `url`; its downloads go to `downloads_dir`."""

    def close(self, tab_id: str) -> None: ...

    def send(self, tab_id: str, method: str, params: dict,
             on_result: Callable[[dict | None, str | None], None]) -> None:
        """One CDP command. Never blocks; `on_result(result, error)` is called
        exactly once, on any thread (`error` is the protocol's message)."""

    def set_event_sink(self, tab_id: str, sink: Callable[[str, dict], None] | None) -> None:
        """Where the tab's CDP events go, `(method, params)`, on any thread. None detaches."""

    def set_state_sink(self, sink: Callable[[str, dict], None] | None) -> None:
        """Where view state goes: `(tab_id, {"url", "title", "loading", "can_back",
        "can_forward"})` (any subset), `(tab_id, {"closed": True})` when the view is
        gone on its own, `(tab_id, {"popup_url": url})` when the page asked for a
        new window."""

    def navigate(self, tab_id: str, url: str) -> None: ...

    def back(self, tab_id: str) -> None: ...

    def forward(self, tab_id: str) -> None: ...

    def reload(self, tab_id: str) -> None: ...

    def stop(self, tab_id: str) -> None: ...

    def place(self, tab_id: str, window_key: object, rect: dict | None) -> None:
        """Show the view in `window_key`'s window at `rect` ({x, y, w, h}, CSS px from
        the window content's top-left); None hides it (it stays alive)."""


class NullHost:
    """The host outside the desktop app: nothing can be shown or driven."""

    def __init__(self, reason: str = NO_ENGINE):
        self.reason = reason

    def usable(self) -> tuple[bool, str]:
        return False, self.reason

    def _refuse(self, *_args, **_kwargs):
        raise HostUnavailable(self.reason)

    create = close = send = set_event_sink = set_state_sink = _refuse
    navigate = back = forward = reload = stop = place = _refuse


_lock = threading.Lock()
_host: TabHost = NullHost()


def set_host(host: TabHost | None) -> None:
    """Install the engine's host (None puts `NullHost` back, e.g. at quit)."""
    global _host
    with _lock:
        _host = host if host is not None else NullHost()


def get_host() -> TabHost:
    with _lock:
        return _host
