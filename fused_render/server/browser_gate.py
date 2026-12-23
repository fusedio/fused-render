"""BROWSER OFF MEANS ABSENT, on the server (D1803): the one gate every browser
and call route stands behind.

`app.py` includes the browser routers with `dependencies=GATE`, so a route
added to one of them later is gated with no line of its own: while the
Experimental "Browser" switch (`browser_enabled`, D1801) is off, each answers
409 `{"error": OFF}` before it reads or writes anything. The files stay on
disk; only the app's own doors to them close.
"""
from __future__ import annotations

from fastapi import Depends, WebSocket
from fastapi.responses import JSONResponse

from fused_render.shell import prefs

OFF = "The browser is off (Settings → Experimental flags → Browser)."


class BrowserOff(Exception):
    pass


async def require_browser() -> None:
    if not prefs.browser_enabled():
        raise BrowserOff()


GATE = [Depends(require_browser)]


async def _refuse(request, _exc) -> JSONResponse | None:
    if isinstance(request, WebSocket):
        await request.close(code=1008)
        return None
    return JSONResponse({"error": OFF}, status_code=409)


def install(app) -> None:
    app.exception_handler(BrowserOff)(_refuse)
