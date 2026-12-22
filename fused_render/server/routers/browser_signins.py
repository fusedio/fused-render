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
def api_signin_sources(x_fused: str | None = Header(default=None)):
    """Where sign-ins can be copied from: the user's Chrome profiles and the
    bots' browsers, each `{kind, id, name, label, …}`. Guarded: the list carries
    Chrome profile names, account emails and bot site lists — a cross-origin or
    DNS-rebinding page must not read it."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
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


@router.post("/api/browser/profiles/{profile_id}/copy-sitedata")
def api_copy_sitedata(profile_id: str, body: dict = Body(default={}), x_fused: str | None = Header(default=None)):
    """History/autofill import is not available yet. The file-level write this
    did can't get the live engine to release the store, and it targets the
    engine's SQLite — which is not what the History page reads (that is the
    profile's own site files). So the route is disabled rather than left as
    attack surface; the real path (seed the profile's site files at creation)
    is a separate change. See `browser_sitedata_copy` for the read/mapping."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    return _error("Importing history and autofill isn't available yet.", 501)
