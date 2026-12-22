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



@router.post("/api/browser/listen")
def api_browser_listen(body: dict = Body(default={}), x_fused: str | None = Header(default=None)):
    """`{op: on|off|transcript, since?, chat?}`: the chat's `browser_listen` /
    `browser_transcript` tools (D1764 / SPEC BT-26, `browser_listen.tool`).
    Loopback only, like the drive route."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    from fused_render import browser_listen

    try:
        return browser_listen.tool(body)
    except browser_listen.Refused as exc:
        return _error(str(exc), exc.status)


@router.get("/api/browser/actions")
def api_browser_actions():
    """`{kind, actions: [{label, icon, prompt}]}` for the browser tab on screen:
    the panel's quick actions, inferred in the app (`browser_actions`, D1748)."""
    from fused_render import browser_actions

    try:
        return browser_actions.for_tab_on_screen()
    except Exception:  # noqa: BLE001 — no actions is a fine answer
        return {"kind": "", "actions": []}
