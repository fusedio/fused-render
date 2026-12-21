"""The chat's browser tools over HTTP (D1745, SPEC BT-19).

The HTTP skin over `browser_drive`: one route, one op per call. Loopback
only: not on the LAN forward allowlist (fused_render/lan.py), so a paired
peer never reaches it. A refusal is `{"error": <sentence>}`.
"""
from __future__ import annotations

from fastapi import APIRouter, Body, Header

from fused_render import browser_drive as drive
from fused_render.server.common import _error, _require_fused

router = APIRouter()


@router.post("/api/browser/drive")
def api_browser_drive(body: dict = Body(default={}), x_fused: str | None = Header(default=None)):
    """`{op, url?, ref?, text?, submit?}` → the snapshot of the browser tab on
    screen (`browser_drive` documents both). A plain `def`: it waits for the
    main thread, so it runs on the server's worker threads."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    try:
        return drive.run(body)
    except drive.Refused as exc:
        return _error(str(exc), exc.status)


@router.post("/api/browser/drive/answer")
def api_browser_drive_answer(body: dict = Body(default={}), x_fused: str | None = Header(default=None)):
    """The tab bar's answer after the person touched the page: `{chat,
    answer: "continue" | "takeover"}` → `{ok: true}` (`browser_drive.answer`)."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    try:
        return drive.answer(body)
    except drive.Refused as exc:
        return _error(str(exc), exc.status)
