"""BROWSER OFF MEANS ABSENT, on the server (D1803): the one gate every browser
and call route stands behind.

`app.py` includes the browser routers with `dependencies=GATE`, so a route
added to one of them later is gated with no line of its own: while the
Experimental "Browser" switch (`browser_enabled`, D1801) is off, each answers
409 `{"error": OFF}` before it reads or writes anything. The files stay on
disk; only the app's own doors to them close.

ASSIST_GATE (D1815) is the same for the routes of "Assisted calls and suggested actions"
alone (listening, call questions, notes, voices, pills): they refuse while
that switch is off, and the tabs' own routes still answer.
"""
from __future__ import annotations

from fastapi import Depends
from fastapi.responses import JSONResponse

from fused_render.shell import prefs

OFF = "The browser is off (Settings → Experimental flags → Browser)."
ASSIST_OFF = ("Assisted calls and suggested actions are off "
              "(Settings → Experimental flags → Assisted calls and suggested actions).")


class BrowserOff(Exception):
    pass


async def require_browser() -> None:
    if not prefs.browser_enabled():
        raise BrowserOff(OFF)


async def require_assist() -> None:
    if not prefs.browser_assist_enabled():
        raise BrowserOff(ASSIST_OFF)


GATE = [Depends(require_browser)]
ASSIST_GATE = [Depends(require_assist)]


async def _refuse(_request, exc) -> JSONResponse:
    return JSONResponse({"error": str(exc)}, status_code=409)


def install(app) -> None:
    app.exception_handler(BrowserOff)(_refuse)
