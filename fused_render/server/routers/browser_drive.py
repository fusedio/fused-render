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
    `browser_transcript` tools (D1781 / SPEC BT-26, `browser_listen.tool`).
    Loopback only, like the drive route."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    from fused_render import browser_listen

    try:
        return browser_listen.tool(body)
    except browser_listen.Refused as exc:
        return _error(str(exc), exc.status)


@router.post("/api/browser/listen/notes")
def api_browser_listen_notes(body: dict = Body(default={}), x_fused: str | None = Header(default=None)):
    """`{path}`: "Summarise now" for an ended call whose summary is pending
    (D1792, `browser_call_notes.retry`): `{started}`; 409 when that call is
    not known any more or its summary already runs."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    from fused_render import browser_call_notes

    path = body.get("path")
    if not browser_call_notes.valid_path(path):
        return _error("'path' is not a call's notes file.")
    if not browser_call_notes.retry(path):
        return _error("That call's summary cannot be written again now.", 409)
    return {"started": True}


@router.get("/api/browser/calls")
def api_browser_calls(limit: int = 20, query: str = "", x_fused: str | None = Header(default=None)):
    """The chat's `calls_list` tool (D1794, `browser_call_record.list_calls`):
    recent calls across profiles, paths and facts only. Works with Browser
    tabs off (the files remain). Loopback only, like the drive route."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    from fused_render import browser_call_record, browser_listen

    return browser_call_record.list_calls(limit, query, live=browser_listen.live_calls())


@router.get("/api/browser/actions")
def api_browser_actions():
    """`{kind, actions: [{label, icon, prompt}]}` for the browser tab on screen:
    the panel's quick actions, inferred in the app (`browser_actions`, D1748)."""
    from fused_render import browser_actions

    try:
        return browser_actions.for_tab_on_screen()
    except Exception:  # noqa: BLE001 — no actions is a fine answer
        return {"kind": "", "actions": []}


@router.get("/api/browser/pills")
def api_browser_pills(url: str = "", profile: str = "", start: int = 0, live: int = 0):
    """`{mode, pills: [{label, icon, prompt, source}], kind}`: the panel
    chat's suggestion pills (`browser_pills`, D1780). From local sources only
    (a few ms) unless `live=1`, which also asks the browser tab on screen.
    `url` empty = a new chat with no site; `profile` empty = every profile."""
    from fused_render import browser_pills

    try:
        return browser_pills.answer(url, profile or None, bool(start), bool(live))
    except Exception:  # noqa: BLE001 — no pills is a fine answer
        return {"mode": "", "pills": [], "kind": ""}


@router.post("/api/browser/call-questions/run")
def api_call_question_run(body: dict = Body(default={}), x_fused: str | None = Header(default=None)):
    """`{id, chip}`: look a call question's prompt chip up in a read-only
    breakout (D1793). `{ok}`, or `{ok: false, handoff: true, prompt}` when
    the page should hand it to the tab's chat instead, or `{ok: false, error}`."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    from fused_render import browser_call_answers as ca

    job = ca.current()
    chip = body.get("chip") if isinstance(body, dict) else None
    if job is None or not isinstance(chip, int) or isinstance(chip, bool):
        return {"ok": False, "error": "This question is gone."}
    return job.run(str(body.get("id") or ""), chip)


@router.post("/api/browser/call-questions/dismiss")
def api_call_question_dismiss(body: dict = Body(default={}), x_fused: str | None = Header(default=None)):
    """`{id}`: the person closed a call question (the panel and the page alike)."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    from fused_render import browser_call_answers as ca

    job = ca.current()
    return {"ok": bool(job is not None and job.dismiss(str((body or {}).get("id") or "")))}


@router.post("/api/browser/pills/click")
def api_browser_pills_click(body: dict = Body(default={}), x_fused: str | None = Header(default=None)):
    """`{profile?, url?, label, icon?, prompt}`: a pill was clicked; counted
    per site of that profile ("" for a new chat's), so a pill clicked twice
    comes back first."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    from fused_render import browser_pills

    if not browser_pills.enabled():
        return {"ok": False}
    try:
        browser_pills.click(str(body.get("url") or ""), str(body.get("profile") or "") or None,
                            body if isinstance(body, dict) else {})
    except Exception:  # noqa: BLE001 — a lost click is harmless
        return {"ok": False}
    return {"ok": True}
