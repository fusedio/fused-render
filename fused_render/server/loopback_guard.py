"""The loopback server's Host check while browser tabs can load web pages (D1698).

Why: a browser tab is a real Chromium view showing arbitrary web content, and
its navigations can be driven by an agent that a page prompt-injected. The
engine refuses this server's loopback host and port in a tab, and
`browser_tabs.page.normalize_url` refuses them at the API, but both judge the
URL: a public DNS name that resolves to 127.0.0.1 (`localtest.me`, a rebinding
domain) reaches this server from a tab all the same, same-origin with itself,
and could read `/api/fs/raw` or run the app's own frontend against the API.
What such a request cannot hide is its `Host` header: it carries the name the
tab used. So while a tab can exist, every HTTP request and WebSocket handshake
whose Host is not a loopback literal with this server's own port
(`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`, the rule
`server/common.py` `ws_origin_ok` applies to sockets, without its
`*.localhost` leniency) is refused with a bare 403.

Active ONLY while the `browser_tabs_enabled` pref is on AND a tab host is
usable (`browser_tabs.host.get_host().usable()`): the desktop app on Apple
Silicon. Everywhere else a server reached under a forwarded name
(Codespaces, an SSH port forward, a dev proxy) keeps working as before.
Requests that came through the LAN listener (`lan.LanApp`, which stamps
`fused.via` on the scope and checks its own Host allow-list) are not judged
here.

Cheap per request: the on/off answer is cached and re-read when prefs.json is
written by this process (`prefs.write_generation`), when the tab host is
replaced, or after TTL_S (a hand edit, the engine going away).
"""
from __future__ import annotations

import logging
import threading
import time

logger = logging.getLogger(__name__)

TTL_S = 1.0

_lock = threading.Lock()
_cache: dict = {"at": float("-inf"), "gen": None, "host": None, "on": False}


def reset_for_tests() -> None:
    with _lock:
        _cache.update(at=float("-inf"), gen=None, host=None, on=False)


def guard_on() -> bool:
    """Is the Host check active (flag on and a usable tab host)? Cached, see the module docstring."""
    from fused_render.browser_tabs import host as tab_host
    from fused_render.shell import prefs

    now = time.monotonic()
    gen = prefs.write_generation()
    h = tab_host.get_host()
    with _lock:
        if _cache["gen"] == gen and _cache["host"] is h and now - _cache["at"] < TTL_S:
            return _cache["on"]
    try:
        on = bool(prefs.browser_tabs_enabled()) and bool(h.usable()[0])
    except Exception:  # noqa: BLE001 — an unreadable pref reads as off, like the tab routes' gate
        logger.debug("loopback guard: could not read the browser-tab state", exc_info=True)
        on = False
    with _lock:
        _cache.update(at=now, gen=gen, host=h, on=on)
    return on


def host_allowed(host: str | None, port: int | None) -> bool:
    """`host` (the Host header) is a loopback literal naming this server's `port`."""
    if not host or not port:
        return False
    h = host.strip().lower()
    return h in (f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}")


def _header(scope, name: bytes) -> str | None:
    for k, v in scope.get("headers") or ():
        if k.lower() == name:
            return v.decode("latin-1")
    return None


class LoopbackHostGuard:
    """Pure-ASGI middleware (module docstring). Outermost, so nothing runs for a refused request."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        kind = scope["type"]
        if kind in ("http", "websocket") and "fused.via" not in scope and guard_on():
            server = scope.get("server") or ()
            port = server[1] if len(server) > 1 else None
            host = _header(scope, b"host")
            if not host_allowed(host, port):
                logger.info("loopback guard: refused %s %s for Host %r (browser tabs are on)",
                            scope.get("method", "WS"), str(scope.get("path", ""))[:120], (host or "")[:100])
                if kind == "websocket":
                    await send({"type": "websocket.close", "code": 1008})
                    return
                await send({"type": "http.response.start", "status": 403,
                            "headers": [(b"content-type", b"text/plain; charset=utf-8"),
                                        (b"content-length", b"9")]})
                await send({"type": "http.response.body", "body": b"forbidden"})
                return
        await self.app(scope, receive, send)
