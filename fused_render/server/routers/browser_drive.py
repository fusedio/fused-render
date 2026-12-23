"""The chat's browser tools over HTTP (D1745, SPEC BT-19).

The HTTP skin over `browser_drive`: one route, one op per call. Loopback
only: not on the LAN forward allowlist (fused_render/lan.py), so a paired
peer never reaches it. A refusal is `{"error": <sentence>}`.
"""
from __future__ import annotations

from fastapi import APIRouter, Body, Header, Request

from fused_render import browser_chrome
from fused_render import browser_drive as drive
from fused_render.server.common import _error, _require_fused

router = APIRouter()


def _guard(request: Request, x_fused: str | None):
    """These act on tabs signed in as the person and can open a microphone:
    X-Fused, AND a request of this machine under one of its own names. A web
    page that re-points its name at 127.0.0.1 is same-origin with us and can
    send any header; its Host is still its own."""
    guard = _require_fused(x_fused)
    if guard is None and not browser_chrome.is_local(request):
        return _error("This computer only.", 403)
    return guard


@router.post("/api/browser/drive")
def api_browser_drive(request: Request, body: dict = Body(default={}), x_fused: str | None = Header(default=None)):
    """`{op, url?, ref?, text?, submit?}` → the snapshot of the browser tab on
    screen (`browser_drive` documents both). A plain `def`: it waits for the
    main thread, so it runs on the server's worker threads."""
    guard = _guard(request, x_fused)
    if guard is not None:
        return guard
    try:
        return drive.run(body)
    except drive.Refused as exc:
        return _error(str(exc), exc.status)



@router.post("/api/browser/listen")
def api_browser_listen(request: Request, body: dict = Body(default={}), x_fused: str | None = Header(default=None)):
    """`{op: on|off|transcript, since?, chat?}`: the chat's `browser_listen` /
    `browser_transcript` tools (D1781 / SPEC BT-26, `browser_listen.tool`).
    Loopback only, like the drive route."""
    guard = _guard(request, x_fused)
    if guard is not None:
        return guard
    from fused_render import browser_listen

    try:
        return browser_listen.tool(body)
    except browser_listen.Refused as exc:
        return _error(str(exc), exc.status)


@router.get("/api/browser/listen/voices")
def api_browser_listen_voices():
    """Settings' list of remembered voices (D1798, SPEC BT-33): `{voices:
    [{profile, profile_name, name, last, site}]}` — names and times, never a
    signature; empty while "Remember voices across calls" is off."""
    from fused_render import browser_voices

    return {"voices": browser_voices.listing()}


@router.post("/api/browser/listen/voices/forget")
def api_browser_listen_voices_forget(body: dict = Body(default={}), x_fused: str | None = Header(default=None)):
    """`{}`: "Forget all voices" — every profile's file goes at once;
    `{profile, name}`: that one person. Open calls drop them too (D1798)."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    from fused_render import browser_voices

    profile, name = body.get("profile"), body.get("name")
    if profile is not None or name is not None:
        if not isinstance(profile, str) or not isinstance(name, str) or not name.strip():
            return _error("'profile' and 'name' must be strings.")
    try:
        if profile is None and name is None:
            return {"forgotten": browser_voices.forget_all()}
        return {"forgotten": int(browser_voices.forget(profile, name))}
    except OSError:
        # Never reported done while a signature stays on disk.
        return _error("Some remembered voices could not be removed.", 500)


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
    recent calls across profiles, paths and facts only. Loopback only, like
    the drive route."""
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


@router.post("/api/browser/call-questions/act")
def api_call_question_act(body: dict = Body(default={}), x_fused: str | None = Header(default=None)):
    """`{id, op, approach?, text?}`: one button of a call question's block
    (D1793) — `run` a way to answer (cancels the run going), `retry`,
    `expand`, `shorter`, `ask` (a typed follow-up), `dismiss`, `added` (Add
    to chat). `{ok}`, or `{ok: false, handoff: true, prompt}` when the chat
    should take it, or `{ok: false, error}`."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    from fused_render import browser_call_answers as ca

    job = ca.current()
    body = body if isinstance(body, dict) else {}
    op = str(body.get("op") or "")
    approach = body.get("approach")
    if approach is not None and (not isinstance(approach, int) or isinstance(approach, bool)):
        return {"ok": False, "error": "Not a way to answer this."}
    if job is None or op not in ("run", "retry", "expand", "shorter", "ask", "dismiss", "added",
                                 "not_for_me", "opened", "remind", "do_it"):
        return {"ok": False, "error": "This question is gone."}
    return job.act(str(body.get("id") or ""), op, approach, str(body.get("text") or "")[:300])


@router.post("/api/browser/call-questions/ask")
def api_call_question_ask(body: dict = Body(default={}), x_fused: str | None = Header(default=None)):
    """`{site, text}`: the person's own typed question during a call, "Ask
    as breakout" (D1800): a new question block whose breakout looks it up;
    nothing enters the tab's chat. `{ok, id}` or `{ok: false, error}`."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    from fused_render import browser_call_answers as ca

    job = ca.current()
    body = body if isinstance(body, dict) else {}
    if job is None:
        return {"ok": False, "error": "No call is being listened to."}
    return job.ask_own(str(body.get("site") or ""), str(body.get("text") or "")[:300])


@router.get("/api/browser/call-breakouts")
def api_call_breakouts(call: str = ""):
    """`{breakouts: [{session, file}]}` of one ended call (the call-end
    line's Open, D1800): ids and folders only."""
    from fused_render import browser_call_record

    try:
        return {"breakouts": browser_call_record.breakouts_of(call) if call else []}
    except Exception:  # noqa: BLE001
        return {"breakouts": []}


@router.post("/api/browser/call-questions/sensitivity")
def api_call_question_sensitivity(body: dict = Body(default={}), x_fused: str | None = Header(default=None)):
    """`{site, level}`: Quiet / Normal / Everything for the tab listening on
    `site` (D1800), this call only."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    from fused_render import browser_call_answers as ca

    job = ca.current()
    body = body if isinstance(body, dict) else {}
    if job is None:
        return {"ok": False}
    return {"ok": job.set_site_sensitivity(str(body.get("site") or ""), str(body.get("level") or ""))}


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
