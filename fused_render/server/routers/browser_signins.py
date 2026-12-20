"""Copy sign-ins into a browser profile over HTTP (D1744, SPEC BT-18).

The HTTP skin over `shell/browser_signin_copy`. The answer is a count and the
signed-in site labels, never a cookie; a refusal is `{"error": <sentence>}`.
"""
from __future__ import annotations

from fastapi import APIRouter, Body, Header

from fused_render.server.common import _error, _require_fused
from fused_render.shell import browser_signin_copy as signins

router = APIRouter()


@router.get("/api/browser/signin-sources")
def api_signin_sources():
    """Where sign-ins can be copied from: the user's Chrome profiles and the
    bots' browsers, each `{kind, id, name, label, …}`."""
    return {"sources": signins.sources()}


@router.post("/api/browser/profiles/{profile_id}/copy-signins")
def api_copy_signins(profile_id: str, body: dict = Body(default={}), x_fused: str | None = Header(default=None)):
    """`{kind: "chrome" | "bot", id}` → `{copied, sites}`. Slow (a headless
    Chrome starts and stops): the page shows it busy meanwhile."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    body = body if isinstance(body, dict) else {}
    try:
        return signins.copy(profile_id, body.get("kind") or "", body.get("id") or "")
    except signins.Refused as exc:
        return _error(str(exc), exc.status)
