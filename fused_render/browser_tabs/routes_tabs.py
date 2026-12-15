"""`/api/browser-tabs/tabs*`: the browser tabs' HTTP API (the tab page's chrome).

Behind the `browser_tabs_enabled` preference: while it is off every route here
answers 404. Reads are plain GETs; every POST/DELETE needs `X-Fused: 1` (D36:
a custom header forces a CORS preflight, so a foreign page, a browser tab's own
content included, cannot fire them blind). Errors are `{"error": "<sentence>"}`:
an unknown tab or profile -> 404; no engine (`HostUnavailable`, the host's own
sentence) or the user holding the tab -> 409; anything else refused -> 400.

`GET /api/browser-tabs/tabs/{tid}?since=<rev>&wait=<s>` is a long-poll: it
answers once the tab's rev differs from `since`, or after `wait` seconds (at
most 25) with the unchanged tab. Every open tab's frame keeps one of these
waiting, so the wait holds no thread: `asyncio.to_thread` would park each poll
on the loop's small shared pool (cpu + 4 workers) for up to 25 s and stall
every other router's blocking work behind them. Instead the registry wakes an
`asyncio.Event` (`tabs.add_listener`) and each check is a non-blocking
`tabs.wait_changed(..., 0)`. The listeners are bounded (`tabs.MAX_LISTENERS`):
past that a poll answers at once.

`GET /api/browser-tabs/tabs[?since=<rev>&wait=<s>]` (D1703) is the same for the whole
registry: `{tabs, engine, rev}`, at once without `since` (or when the
registry's revision differs from it), else once anything changes or after
`wait` seconds. A window follows it to add the tabs a popup or an agent
opened (`surfaced: false`), claiming each (`POST …/{tid}/claim`, first caller
wins) so only one window shows it.
"""
from __future__ import annotations

import asyncio
import functools
import logging
from typing import Any

from fastapi import APIRouter, Body, Header, Query

from fused_render.browser_tabs import profiles, tabs
from fused_render.browser_tabs.host import HostUnavailable, get_host
from fused_render.browser_tabs.page import BadUrl
from fused_render.server.common import _error, _require_fused

log = logging.getLogger(__name__)

router = APIRouter()

MAX_WAIT_S = 25.0


def _enabled() -> bool:
    from fused_render.shell import prefs

    try:
        return prefs.browser_tabs_enabled()
    except Exception:  # noqa: BLE001 — an unreadable prefs file reads as off, like the default
        return False


def engine_state() -> dict:
    try:
        usable, reason = get_host().usable()
    except Exception as e:  # noqa: BLE001 — a host that throws is not usable
        usable, reason = False, str(e)
    return {"usable": bool(usable), "reason": "" if usable else str(reason or "")}


def _as_error(e: Exception):
    """The JSON error for an exception the registry raises on purpose, None for anything else."""
    if isinstance(e, tabs.TabNotFound):
        return _error(str(e) or "no such browser tab", 404)
    if isinstance(e, profiles.UnknownProfile):
        return _error(str(e) or "no such browser profile", 404)
    if isinstance(e, (tabs.TabDriverError, HostUnavailable)):
        return _error(str(e), 409)
    if isinstance(e, (tabs.TabError, BadUrl, profiles.ProfileError)):
        return _error(str(e), 400)
    return None


def _errors(fn):
    try:
        return fn()
    except Exception as e:
        resp = _as_error(e)
        if resp is None:
            raise
        return resp


async def _wait_changed(tid: str, rev: int, wait_s: float):
    """`tabs.wait_changed` without a thread: woken by the registry, bounded by `wait_s`."""
    loop = asyncio.get_running_loop()
    changed = asyncio.Event()

    def wake():
        loop.call_soon_threadsafe(changed.set)

    if not tabs.add_listener(wake):
        return tabs.wait_changed(tid, rev, 0)  # too many waiting already: answer now, the page polls again
    try:
        deadline = loop.time() + wait_s
        while True:
            changed.clear()
            t = tabs.wait_changed(tid, rev, 0)  # after clear(): a change from here on sets the event
            if t is not None:
                return t
            left = deadline - loop.time()
            if left <= 0:
                return None
            try:
                await asyncio.wait_for(changed.wait(), left)
            except asyncio.TimeoutError:
                return None
    finally:
        tabs.remove_listener(wake)


async def _wait_registry(rev: int, wait_s: float) -> None:
    """Until the registry's revision differs from `rev`, or `wait_s` passes. No thread, like `_wait_changed`."""
    loop = asyncio.get_running_loop()
    changed = asyncio.Event()

    def wake():
        loop.call_soon_threadsafe(changed.set)

    if not tabs.add_listener(wake):
        return
    try:
        deadline = loop.time() + wait_s
        while True:
            changed.clear()
            if tabs.list_since(rev) is not None:
                return
            left = deadline - loop.time()
            if left <= 0:
                return
            try:
                await asyncio.wait_for(changed.wait(), left)
            except asyncio.TimeoutError:
                return
    finally:
        tabs.remove_listener(wake)


def _since_wait(since, wait) -> tuple[int | None, float] | None:
    """(`since` as an int or None, `wait` clamped to [0, MAX_WAIT_S]); None when either is malformed."""
    try:
        rev = int(since) if since is not None else None
        wait_s = min(max(0.0, float(wait)), MAX_WAIT_S) if wait is not None else 0.0
    except ValueError:
        return None
    if wait_s != wait_s:  # NaN
        wait_s = 0.0
    return rev, wait_s


def _handled(fn):
    """Flag gate, header guard (a route taking `x_fused` mutates), and the registry's errors as JSON."""
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        if not _enabled():
            return _error("not found", 404)
        if "x_fused" in kwargs:
            guard = _require_fused(kwargs["x_fused"])
            if guard is not None:
                return guard
        return _errors(lambda: fn(*args, **kwargs))
    return wrapper


def _body(body) -> dict:
    # Bodies are typed Any so FastAPI never answers 422 ahead of the flag gate (a 404 must not leak).
    if not isinstance(body, dict):
        raise tabs.TabError("send a JSON object")
    return body


@router.get("/api/browser-tabs/tabs")
async def tabs_list(since: str | None = Query(default=None), wait: str | None = Query(default=None)):
    if not _enabled():
        return _error("not found", 404)
    parsed = _since_wait(since, wait)
    if parsed is None:
        return _error("since must be a whole number and wait a number of seconds", 400)
    rev, wait_s = parsed
    if rev is not None and wait_s > 0:
        await _wait_registry(rev, wait_s)
    rev, rows = tabs.list_since(None)
    return {"tabs": rows, "engine": engine_state(), "rev": rev}


@router.post("/api/browser-tabs/tabs")
@_handled
def tabs_open(body: Any = Body(default=None), x_fused: str | None = Header(default=None)):
    body = _body(body)
    return tabs.open_tab(body.get("profile"), body.get("url") or "")


@router.get("/api/browser-tabs/tabs/{tid}")
async def tabs_get(tid: str, since: str | None = Query(default=None), wait: str | None = Query(default=None)):
    if not _enabled():
        return _error("not found", 404)
    if since is not None and wait is not None:
        parsed = _since_wait(since, wait)
        if parsed is None:
            return _error("since must be a whole number and wait a number of seconds", 400)
        rev, wait_s = parsed
        try:
            await _wait_changed(tid, rev, wait_s)
        except Exception as e:
            resp = _as_error(e)
            if resp is None:
                raise
            return resp
    t = tabs.get(tid)
    if t is None:
        return _error("no such browser tab", 404)
    return t


@router.delete("/api/browser-tabs/tabs/{tid}")
@_handled
def tabs_close(tid: str, x_fused: str | None = Header(default=None)):
    tabs.close_tab(tid)
    return {"ok": True}


@router.post("/api/browser-tabs/tabs/{tid}/navigate")
@_handled
def tabs_navigate(tid: str, body: Any = Body(default=None), x_fused: str | None = Header(default=None)):
    return tabs.navigate(tid, _body(body).get("url") or "")


def _op_route(name: str, fn):
    @router.post(f"/api/browser-tabs/tabs/{{tid}}/{name}", name=f"browser_tab_{name.replace('-', '_')}")
    @_handled
    def route(tid: str, x_fused: str | None = Header(default=None)):
        return fn(tid)
    return route


for _name, _fn in (("back", tabs.back), ("forward", tabs.forward), ("reload", tabs.reload), ("stop", tabs.stop),
                   ("take-over", tabs.take_over), ("hand-back", tabs.hand_back), ("claim", tabs.claim)):
    _op_route(_name, _fn)
