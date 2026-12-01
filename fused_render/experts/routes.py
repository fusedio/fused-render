"""`/api/experts*`: the Bots page's routes and the session MCP servers' door.

With the switch off every path is the unknown-path 404 (`flag.off_middleware`). Writes need `X-Fused: 1`. Errors are
`{"error": sentence}`: 400 a bad body, 404 an unknown expert, 409 a taken name or a busy expert. Routes are
plain `def`s (FastAPI's threadpool): they read files and run git, never on the event loop.
"""
from __future__ import annotations

import functools
import os
import time

from fastapi import APIRouter, Body, Header, Query
from fastapi.responses import JSONResponse

from fused_render.server.common import _error, _require_fused
from fused_render.experts import appdoor, chat, history, launch, notes, services, show, store, tasks, update
from fused_render.bots import tasktools
from fused_render.experts import home as hm

router = APIRouter()
P = "/api/experts"
FIELDS = ("name", "about", "folder", "face", "backend", "model", "effort")


def _handled(fn):
    @functools.wraps(fn)
    def wrap(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except KeyError:
            return _error("no such expert", 404)
        except (store.Taken, update.Busy) as e:
            return _error(str(e), 409)
        except ValueError as e:
            return _error(str(e), 400)
    return wrap


def _spec(spec_id: str) -> store.Expert:
    s = store.get(spec_id)
    if s is None:
        raise KeyError(spec_id)
    return store.settle_backend(s)  # its agent switched off: moved to the next one on, and saved


def _fields(body) -> dict:
    if not isinstance(body, dict) or set(body) - set(FIELDS):
        raise ValueError(f"the body is an object with any of {', '.join(FIELDS)}")
    return body


def _created(home: str) -> float:
    """When the home folder was made (epoch seconds): a never-chatted expert's place in the Bots list."""
    try:
        st = os.stat(home)
    except OSError:
        return 0
    return getattr(st, "st_birthtime", None) or st.st_mtime


def _row(s: store.Expert) -> dict:
    st = chat.load(s.home)
    # After Clear, the folded chat's last message keeps the row's place.
    last = chat.last(s.home, st["main"] or (st["folded"][-1]["session_id"] if st["folded"] else ""))
    return {**s.manifest(), "home": s.home, "working": bool(store.live_runs(s.home)), "created": _created(s.home),
            "last": {"text": last["text"], "at": last["at"]} if last else None,
            # Learning: a run in progress, when the last one ended, and whether one ended since the user last
            # opened the Learning tab.
            "updating": update.learning(s.home), "last_update": st["last_update"] or None,
            "new": st["last_update"] > st["seen"],
            "pinned": bool(st.get("pinned"))}  # at the top of the Bots list (chat.set_pinned)


@router.get(P)
@_handled
def experts_list():
    return [_row(store.settle_backend(s)) for s in store.all()]


@router.post(P)
@_handled
def experts_create(body: dict = Body(...), x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    f = _fields(body)
    backend = str(f.get("backend") or "claude")
    # Model and effort are fixed per expert (store.DEFAULT_MODEL / DEFAULT_EFFORT when the form says nothing).
    pick = {k: str(f[k]) for k in ("model", "effort") if k in f}
    return _row(store.create(str(f.get("name") or ""), str(f.get("about") or ""), str(f.get("folder") or ""),
                             f.get("face"), backend=backend, **pick))


@router.patch(P + "/{spec_id}")
@_handled
def experts_patch(spec_id: str, body: dict = Body(...), x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    return _row(store.update(spec_id, **_fields(body)))


@router.delete(P + "/{spec_id}")
@_handled
def experts_delete(spec_id: str, x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    store.delete(spec_id)
    return {"ok": True}


@router.get(P + "/{spec_id}/chat")
@_handled
def experts_chat(spec_id: str):
    return chat.view(_spec(spec_id).home)


@router.post(P + "/{spec_id}/chat/clear")
@_handled
def experts_chat_clear(spec_id: str, x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    return chat.clear(_spec(spec_id).home)


@router.get(P + "/{spec_id}/chat/export")
@_handled
def experts_chat_export(spec_id: str):
    """The main chat as Markdown, `{name, text}`: the task chat's own export (`routers/tasks._export_markdown`), titled
    with the expert's name. Earlier, cleared chats are not in it."""
    from fused_render.claude_agent import agent_module
    from fused_render.server.routers import tasks

    s = _spec(spec_id)
    sid = chat.load(s.home)["main"]
    if not sid:
        return _error("There is no chat to export yet.", 409)
    hist = agent_module()._history(s.home, sid, transcript=chat.transcript(s.home, sid))
    task = {"title": s.name, "target": s.home, "session_id": sid}
    return {"name": tasks._export_name(task, "md"),
            "text": tasks._export_markdown(task, hist.get("turns") or [], hist.get("backend") or "")}


@router.get(P + "/{spec_id}/package")
@_handled
def experts_package_plan(spec_id: str):
    """What exporting this expert as a `.fusedexpert` would carry (`package.plan`): the export dialog's model."""
    from fused_render.experts import package

    return package.plan(spec_id)


@router.post(P + "/{spec_id}/package")
@_handled
def experts_package_write(spec_id: str, body: dict = Body(default=None), x_fused: str | None = Header(default=None)):
    """`{memory?, file_name?}`: write the `.fusedexpert` into Downloads and answer `{ok, path}`."""
    if guard := _require_fused(x_fused):
        return guard
    from fused_render.experts import package
    from fused_render.server.routers.appfile import _export_destination_dir

    body = body if isinstance(body, dict) else {}
    name = body.get("file_name") if isinstance(body.get("file_name"), str) else None
    return {"ok": True, "path": package.write(spec_id, memory=body.get("memory") is True, file_name=name,
                                              dest_dir=_export_destination_dir())}


@router.post(P + "/{spec_id}/seen")
@_handled
def experts_seen(spec_id: str, x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    chat.mark_seen(_spec(spec_id).home)
    return {"ok": True}


@router.post(P + "/{spec_id}/pin")
@_handled
def experts_pin(spec_id: str, body: dict = Body(...), x_fused: str | None = Header(default=None)):
    """`{pinned}`: at the top of the Bots list, or back in its order."""
    if guard := _require_fused(x_fused):
        return guard
    chat.set_pinned(_spec(spec_id).home, bool(body.get("pinned")))
    return {"ok": True}


@router.get(P + "/{spec_id}/memory")
@_handled
def experts_memory(spec_id: str):
    return {"text": hm.read_text(os.path.join(_spec(spec_id).home, "memory.md"))}


@router.get(P + "/{spec_id}/skills")
@_handled
def experts_skills(spec_id: str):
    return {"skills": hm.skills(_spec(spec_id).home)}


def _skill_write(spec_id: str, name: str, fn) -> dict:
    """One Settings edit of a skill, committed by itself (only that skill's folder, so an open session's own edits
    stay for its turn's commit)."""
    home = _spec(spec_id).home
    name = fn(home)
    history.commit(home, f"You edited the skill {name}", (os.path.join(".claude", "skills", name),))
    return {"skills": hm.skills(home)}


@router.put(P + "/{spec_id}/skills/{name}")
@_handled
def experts_skill_save(spec_id: str, name: str, body: dict = Body(...), x_fused: str | None = Header(default=None)):
    """`{description, body, new?}`: write a skill from the Settings form; `new` refuses a taken or bad name."""
    if guard := _require_fused(x_fused):
        return guard
    return _skill_write(spec_id, name, lambda home: hm.skill_save(
        home, name, str(body.get("description") or ""), str(body.get("body") or ""), bool(body.get("new"))))


@router.delete(P + "/{spec_id}/skills/{name}")
@_handled
def experts_skill_delete(spec_id: str, name: str, x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    return _skill_write(spec_id, name, lambda home: hm.skill_delete(home, name) or name.strip())


@router.get(P + "/{spec_id}/notes")
@_handled
def experts_notes(spec_id: str):
    return {"notes": notes.list(_spec(spec_id))}


@router.delete(P + "/{spec_id}/notes/{name}")
@_handled
def experts_note_delete(spec_id: str, name: str, x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    return {"ok": True} if notes.delete(_spec(spec_id), name) else _error("no such note", 404)


@router.get(P + "/{spec_id}/changes")
@_handled
def experts_changes(spec_id: str):
    home = _spec(spec_id).home
    history.commit_edits(home)
    return {"changes": history.changes(home)}


@router.get(P + "/{spec_id}/changes/{sha}")
@_handled
def experts_change(spec_id: str, sha: str):
    home = _spec(spec_id).home
    text = history.diff(home, sha)
    return _error("no such change", 404) if text is None else {"diff": text, **history.learned(home, sha)}


@router.post(P + "/{spec_id}/update")
@_handled
def experts_update(spec_id: str, x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    started = update.start(_spec(spec_id))
    return JSONResponse({"started": started}, status_code=202 if started else 200)


# ------------------------------------------------------- session MCP door ---
#: The tools that ask the user every time (launch.spec `ask`), by server, as the server-side gate reads them.
_GATED = {show.SERVER: (show.CREATE,), tasks.SERVER: (tasktools.START,)}
# `bots/botmcp.py` for one services server of a session (launch.session_servers); after the routes above, so a
# literal segment such as `changes` wins.
# ---------------------------------------------------------- the app door (§18) ---
# `fused.bots` on an app page reaches an expert through these three and the bots' roster (`appdoor.py`). The app
# is named by the X-Fused-Page header, never by the body, and reads only the turns it started (the bots' rule,
# docs/bots.md §13).
def _app(x_fused_page):
    from fused_render.bots import routes as bot_routes  # lazy: the bots layer imports half the server

    return bot_routes, bot_routes._app_key(x_fused_page)


def _app_refused(e: appdoor.Refused, s: store.Expert):
    return JSONResponse({"error": str(e), "reason": e.reason, "task": "",
                         "status": "running" if appdoor.busy(s.home) else "idle"}, status_code=409)


@router.post(P + "/{spec_id}/app_send")
@_handled
def experts_app_send(spec_id: str, body: dict = Body(...), x_fused: str | None = Header(default=None),
                     x_fused_page: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    s = _spec(spec_id)
    br, key = _app(x_fused_page)
    body = body if isinstance(body, dict) else {}
    text = str(body.get("text") or "").strip()
    files = body.get("files") if isinstance(body.get("files"), list) else []
    if not text and not files:
        raise ValueError("empty message")
    addr = br._own_addr(key, body["addr"]) if body.get("addr") else ""
    decoded = br.decode_files(files)  # a bad file is a 400 before anything is stored or sent
    try:
        out = appdoor.send(s, key, text, decoded, addr)
    except appdoor.Refused as e:
        return _app_refused(e, s)
    # `vision`: the expert opens an attached image with its own file tools.
    return {"ok": True, "seq": 1, "vision": True, **out}


@router.get(P + "/{spec_id}/app_events")
@_handled
def experts_app_events(spec_id: str, addr: str = Query(default=""), since: str = Query(default="0"),
                       x_fused_page: str | None = Header(default=None)):
    s = _spec(spec_id)
    br, key = _app(x_fused_page)
    try:
        cur = int(since or 0)
    except (TypeError, ValueError):
        cur = 0
    evs, live = appdoor.events(s, br._own_addr(key, addr), cur)
    return {"events": evs, "live": live, "status": "running" if live else "idle", "ts": time.time()}


@router.post(P + "/{spec_id}/app_stop")
@_handled
def experts_app_stop(spec_id: str, body: dict = Body(...), x_fused: str | None = Header(default=None),
                     x_fused_page: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    s = _spec(spec_id)
    br, key = _app(x_fused_page)
    try:
        appdoor.stop(s, br._own_addr(key, (body if isinstance(body, dict) else {}).get("addr")))
    except appdoor.Refused as e:
        return _app_refused(e, s)
    return {"ok": True}


def _session(spec_id: str, token: str, server: str):
    s = _spec(spec_id)
    if not launch.check_token(spec_id, token):
        return s, _error("bad or expired session token", 403)
    if server not in services.SERVERS + (show.SERVER, tasks.SERVER):
        raise ValueError("unknown server")
    return s, None


@router.get(P + "/{spec_id}/{server}/tools")
@_handled
def experts_session_tools(spec_id: str, server: str, token: str = Query("")):
    s, refused = _session(spec_id, token, server)
    if refused:
        return refused
    if server == tasks.SERVER:
        return {"tools": tasks.mcp_tools(s)}
    return {"tools": show.mcp_tools() if server == show.SERVER else services.mcp_tools(server)}


@router.post(P + "/{spec_id}/{server}/tool")
@_handled
def experts_session_tool(spec_id: str, server: str, body: dict = Body(...),
                             x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    s, refused = _session(spec_id, str(body.get("token") or ""), server)
    args = body.get("args") if isinstance(body.get("args"), dict) else {}
    if refused:
        return refused
    name = str(body.get("name") or "")
    # A Copilot or Cursor session's MCP servers carry its run id (`agent._copilot_argv`, `_cursor_argv`), and
    # its gated tools (the launch spec's `ask`: a new canvas, a new task) get their card from the server
    # (`launch.ask_card`). A Claude session sends no run id: Claude Code's own ask rule raised the card before
    # the call reached here.
    run_id = str(body.get("run_id") or "")
    if run_id and name in _GATED.get(server, ()) and not launch.ask_card(s, run_id, f"mcp__{server}__{name}", args):
        return {"content": [{"type": "text", "text": launch.DECLINED}], "isError": True}
    if server == tasks.SERVER:
        return tasks.call(s, name, args)
    return show.call(s, name, args) if server == show.SERVER else services.call(s, server, name, args)
