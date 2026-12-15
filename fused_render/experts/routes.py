"""`/api/experts*`: the Bots page's routes and the session MCP servers' door.

Writes need `X-Fused: 1`. Errors are `{"error": sentence}`: 400 a bad body, 404 an unknown expert, 409 a taken
name or a busy expert. Routes are plain `def`s (FastAPI's threadpool): they read files and run git, never on the
event loop.
"""
from __future__ import annotations

import functools
import os
import threading
import time

from fastapi import APIRouter, Body, Header, Query
from fastapi.responses import JSONResponse

from fused_render.server.common import _error, _require_fused
from fused_render.experts import (appdoor, chat, history, launch, notes, overview, owned, place_learn, places,
                                  services, show, store, tasks, update)
from fused_render.bots import tasktools
from fused_render.experts import home as hm

router = APIRouter()
P = "/api/experts"
FIELDS = ("name", "about", "folder", "face", "backend", "model", "effort", "places")


def _handled(fn):
    @functools.wraps(fn)
    def wrap(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except _NoPlace:
            return _error("no such place", 404)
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


# The app that owns an expert, for its row's "from <App>" line: its home folder (`owned.home_of`), else by one walk
# of the workspace, kept for a short while since the Bots page polls the list.
_PLACES_TTL_S = 30.0
_PLACES: dict = {"at": 0.0, "map": None, "root": None}
_PLACES_LOCK = threading.Lock()


def _workspace_apps_by_id() -> dict[str, str]:
    from fused_render import app_hidden, app_listing
    from fused_render import app_id as app_identity
    from fused_render.shell.seed import fused_dir

    root = fused_dir()  # kept per root: the workspace can move (FUSED_RENDER_DIR, tests)
    with _PLACES_LOCK:
        if _PLACES["map"] is not None and _PLACES["root"] == root and \
                time.monotonic() - _PLACES["at"] < _PLACES_TTL_S:
            return _PLACES["map"]
    found: dict[str, str] = {}
    try:
        for r in app_hidden.drop_hidden(app_listing.discover_workspace_apps(root)):
            aid = app_identity.app_id(r["entry_html"]) if r.get("entry_html") else None
            if aid and aid not in found:
                found[aid] = r["path"]
    except Exception:  # noqa: BLE001 - an unwalkable workspace names no app
        found = {}
    with _PLACES_LOCK:
        _PLACES.update(at=time.monotonic(), map=found, root=root)
    return found


def _app_place(s: store.Expert, cache: dict) -> dict:
    """`{app_name, app_dir}` of the installed app that owns `s`, both None when it owns none or none is found."""
    if not s.app:
        return {"app_name": None, "app_dir": None}
    where = owned.home_of(s)
    if where is None:
        if s.app not in cache:
            cache[s.app] = _workspace_apps_by_id().get(s.app)
        where = cache[s.app]
    return {"app_name": os.path.basename(where.rstrip(os.sep)) if where else None, "app_dir": where}


def _row(s: store.Expert, places: dict | None = None) -> dict:
    st = chat.load(s.home)
    # After Clear, the folded chat's last message keeps the row's place.
    last = chat.last(s.home, st["main"] or (st["folded"][-1]["session_id"] if st["folded"] else ""))
    return {**s.manifest(), "home": s.home, "working": bool(store.live_runs(s.home)), "created": _created(s.home),
            "last": {"text": last["text"], "at": last["at"]} if last else None,
            # Learning: a run in progress (its own, or one of a folder it lives in), when the last one ended, and
            # whether one ended since the user last opened the Learning tab.
            "updating": update.learning(s.home) or place_learn.learning(s), "last_update": st["last_update"] or None,
            "new": st["last_update"] > st["seen"],
            "pinned": bool(st.get("pinned")),  # at the top of the Bots list (chat.set_pinned)
            **_lives(s),
            **_app_place(s, {} if places is None else places)}


def _lives(s: store.Expert) -> dict:
    """`{place_count, waiting}`: the folders it has a place in, and the conversations waiting across them (its
    patterns, `places`, are in the manifest)."""
    rows = places.of(s)
    return {"place_count": len(rows), "waiting": sum(place_learn.count(s, p) for p in rows)}


def _place(s: store.Expert, pid: str) -> places.Place:
    p = places.get(s, pid)
    if p is None:
        raise _NoPlace(pid)
    return p


class _NoPlace(LookupError):
    pass


_TASK_ROWS_TTL_S = 5.0
_TASK_ROWS: dict = {"at": 0.0, "rows": None}


def _task_rows() -> list | None:
    """The task listing for the places' `tasks_running`, kept a few seconds (the pages poll the places); None
    when it is down (no counts)."""
    if _TASK_ROWS["rows"] is not None and time.monotonic() - _TASK_ROWS["at"] < _TASK_ROWS_TTL_S:
        return _TASK_ROWS["rows"]
    try:
        rows = tasktools.rows()
    except Exception:  # noqa: BLE001
        return None
    _TASK_ROWS.update(at=time.monotonic(), rows=rows)
    return rows


def place_row(s: store.Expert, p: places.Place) -> dict:
    """A place as the pages draw it. `exists`: the folder is there and the expert still lives exactly in it."""
    st = chat.load(p.home)
    last = chat.last(p.home, st["main"] or (st["folded"][-1]["session_id"] if st["folded"] else ""))
    folder = places.checked_dir(s, p)
    return {"id": p.id, "expert": s.id, "key": p.key, "home": p.home, "dir": p.dir, "name": p.name,
            "exists": bool(folder), "created": p.created,
            "last": {"text": last["text"], "at": last["at"]} if last else None,
            "facts": len(hm.fact_lines(hm.read_text(os.path.join(p.home, "memory.md")))),
            "waiting": place_learn.count(s, p), "working": bool(store.live_runs(p.home)),
            "tasks_running": tasks.running(folder, _task_rows() or []) if folder else 0}


@router.get(P)
@_handled
def experts_list():
    places: dict = {}  # one lookup per owning app per request
    return [_row(store.settle_backend(s), places) for s in store.all()]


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
                             f.get("face"), backend=backend, places=f.get("places"), **pick))


@router.get(P + "/here")
@_handled
def experts_here(path: str = Query(default="")):
    """The experts that live at `path` (a file or a folder), each with the folder it lives in there (`dir`) and
    its place in it when it has one yet (a read makes none). Declared before the `/{spec_id}` routes."""
    out = []
    for s, folder in places.living(path):
        s = store.settle_backend(s)
        p = places.for_dir(s, folder)
        out.append({"id": s.id, "name": s.name, "about": s.about, "face": s.face, "backend": s.backend,
                    "model": s.model, "effort": s.effort, "dir": folder, "place": place_row(s, p) if p else None})
    return {"experts": out}


# ------------------------------------------------------- experts an app owns ---
# The shell's app page names the app by its folder (`app`); a page names none: its app is the one the
# X-Fused-Page header resolves to (`routers/tasks._page_scope`, the bots' door's rule), and with that header only
# the reads and `restore` answer, for that app alone. Declared before the `/{spec_id}/…` routes.
def _owned_app(app, x_fused_page) -> tuple[str, bool]:
    """`(app folder, from a page)`. Raises ValueError."""
    if x_fused_page:
        from fused_render.server.routers.tasks import _page_scope  # lazy: that router imports half the server

        _page, app_dir, _entry = _page_scope(x_fused_page)
        if not app_dir:
            raise ValueError("X-Fused-Page must name the calling page by its absolute path")
        return app_dir, True
    app = os.path.expanduser(str(app or "").strip())
    if not app or not os.path.isabs(app):
        raise ValueError("app: expected the app's absolute folder")
    app = os.path.normpath(app)
    if not os.path.isdir(app):
        raise ValueError(f"{app} is not a folder")
    return app, False


def _shell_only(body, x_fused, x_fused_page):
    """The app folder of a shell-only write, else the refusal to answer. Raises ValueError."""
    if guard := _require_fused(x_fused):
        return None, guard
    if x_fused_page:
        return None, _error("only the Fused Render app can change which experts an app owns", 403)
    body = body if isinstance(body, dict) else {}
    return _owned_app(body.get("app"), None)[0], None


@router.get(P + "/owned")
@_handled
def experts_owned(app: str = Query(default=""), x_fused_page: str | None = Header(default=None)):
    """`{experts: owned.resolve}` for the calling page's app, or `?app=` for the shell."""
    app_dir, _page = _owned_app(app, x_fused_page)
    return {"experts": owned.resolve(app_dir)}


@router.post(P + "/owned/link")
@_handled
def experts_owned_link(body: dict = Body(...), x_fused: str | None = Header(default=None),
                       x_fused_page: str | None = Header(default=None)):
    """`{app, expert}`: make an existing expert the app's own."""
    app_dir, refused = _shell_only(body, x_fused, x_fused_page)
    if refused:
        return refused
    return {**owned.link(app_dir, str(body.get("expert") or "")), "experts": owned.resolve(app_dir)}


@router.post(P + "/owned/create")
@_handled
def experts_owned_create(body: dict = Body(...), x_fused: str | None = Header(default=None),
                         x_fused_page: str | None = Header(default=None)):
    """`{app, name, about}`: a new expert, made the app's own. A link that is refused takes the new expert back."""
    app_dir, refused = _shell_only(body, x_fused, x_fused_page)
    if refused:
        return refused
    if not owned._entry(app_dir):
        raise ValueError(f"{app_dir} is not an app")
    s = store.create(str(body.get("name") or ""), str(body.get("about") or ""))
    try:
        linked = owned.link(app_dir, s.id)
    except Exception:
        store.delete(s.id, tombstone=False)
        raise
    return {**linked, "experts": owned.resolve(app_dir)}


@router.post(P + "/owned/unlink")
@_handled
def experts_owned_unlink(body: dict = Body(...), x_fused: str | None = Header(default=None),
                         x_fused_page: str | None = Header(default=None)):
    """`{app, expert}` (`expert` the declared id): the app no longer owns it; the expert stays, as the user's own."""
    app_dir, refused = _shell_only(body, x_fused, x_fused_page)
    if refused:
        return refused
    owned.unlink(app_dir, str(body.get("expert") or ""))
    return {"ok": True, "experts": owned.resolve(app_dir)}


@router.post(P + "/owned/pack")
@_handled
def experts_owned_pack(body: dict = Body(...), x_fused: str | None = Header(default=None),
                       x_fused_page: str | None = Header(default=None)):
    """`{app}`: write the app's packed expert files now (`owned.pack`: `{written, included, refused}`)."""
    app_dir, refused = _shell_only(body, x_fused, x_fused_page)
    if refused:
        return refused
    return owned.pack(app_dir)


@router.post(P + "/owned/restore")
@_handled
def experts_owned_restore(body: dict = Body(default=None), x_fused: str | None = Header(default=None),
                          x_fused_page: str | None = Header(default=None)):
    """`{expert}` (the declared id), plus `{app}` from the shell: bring back an expert the user deleted. From a page
    only its own app's (`app` in the body is then ignored)."""
    if guard := _require_fused(x_fused):
        return guard
    body = body if isinstance(body, dict) else {}
    app_dir, _page = _owned_app(body.get("app"), x_fused_page)
    row = owned.restore(app_dir, str(body.get("expert") or ""))
    return {"ok": True, "expert": row, "experts": owned.resolve(app_dir)}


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


@router.get(P + "/{spec_id}/overview")
@_handled
def experts_overview(spec_id: str):
    return overview.read(_spec(spec_id))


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
    return _error("no such change", 404) if text is None else {"diff": text, **history.change_facts(home, sha), **history.learned(home, sha)}


@router.post(P + "/{spec_id}/update")
@_handled
def experts_update(spec_id: str, x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    # Its folders' waiting runs first, then its own update (place_learn.learn_now); with no place that has
    # anything waiting this is `update.start`.
    started = place_learn.learn_now(_spec(spec_id))
    return JSONResponse({"started": started}, status_code=202 if started else 200)


# ------------------------------------------------------ the folders it lives in ---
@router.get(P + "/{spec_id}/places")
@_handled
def experts_places(spec_id: str):
    """`{places: [PlaceRow]}`, latest activity first."""
    s = _spec(spec_id)
    rows = [place_row(s, p) for p in places.of(s)]
    return {"places": sorted(rows, key=lambda r: (-max(float((r["last"] or {}).get("at") or 0), r["created"]),
                                                  r["id"]))}


@router.post(P + "/{spec_id}/places")
@_handled
def experts_place_ensure(spec_id: str, body: dict = Body(...), x_fused: str | None = Header(default=None)):
    """`{path}` (a file or a folder): the expert's place in the folder it lives in there, made when missing. 400
    when it does not live there."""
    if guard := _require_fused(x_fused):
        return guard
    s = _spec(spec_id)
    path = str((body if isinstance(body, dict) else {}).get("path") or "")
    folder = places.root_of(s, path)
    if not folder:
        raise ValueError(f"{s.name} does not live in that folder.")
    return {"place": place_row(s, places.ensure(s, folder))}


@router.get(P + "/{spec_id}/places/{pid}")
@_handled
def experts_place(spec_id: str, pid: str):
    s = _spec(spec_id)
    return {"place": place_row(s, _place(s, pid))}


@router.delete(P + "/{spec_id}/places/{pid}")
@_handled
def experts_place_leave(spec_id: str, pid: str, x_fused: str | None = Header(default=None)):
    """The expert leaves one folder: its chat there and that folder's memory go to the trash folder; what it
    learned elsewhere stays."""
    if guard := _require_fused(x_fused):
        return guard
    s = _spec(spec_id)
    places.leave(s, _place(s, pid))
    return {"ok": True}


@router.get(P + "/{spec_id}/places/{pid}/chat")
@_handled
def experts_place_chat(spec_id: str, pid: str):
    s = _spec(spec_id)
    return places.view(_place(s, pid))


@router.post(P + "/{spec_id}/places/{pid}/chat/clear")
@_handled
def experts_place_chat_clear(spec_id: str, pid: str, x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    s = _spec(spec_id)
    return places.clear(_place(s, pid))


@router.get(P + "/{spec_id}/places/{pid}/memory")
@_handled
def experts_place_memory(spec_id: str, pid: str):
    s = _spec(spec_id)
    return {"text": hm.read_text(os.path.join(_place(s, pid).home, "memory.md"))}


@router.put(P + "/{spec_id}/places/{pid}/memory")
@_handled
def experts_place_memory_put(spec_id: str, pid: str, body: dict = Body(...),
                             x_fused: str | None = Header(default=None)):
    """`{text, base?}`: what it knows about this folder, from the pane's editor. `base` is the text the draft
    began from: when the file moved on since, both sides' lines are kept."""
    if guard := _require_fused(x_fused):
        return guard
    s = _spec(spec_id)
    p = _place(s, pid)
    body = body if isinstance(body, dict) else {}
    text = place_learn.write_memory(p, body.get("text"), body.get("base"))
    history.commit(s.home, f"You edited what it knows about {p.name}",
                   [os.path.relpath(os.path.join(p.home, "memory.md"), s.home)])
    return {"text": text}


@router.get(P + "/{spec_id}/places/{pid}/waiting")
@_handled
def experts_place_waiting(spec_id: str, pid: str):
    s = _spec(spec_id)
    return {"waiting": place_learn.waiting(s, _place(s, pid))}


@router.post(P + "/{spec_id}/places/{pid}/learn")
@_handled
def experts_place_learn(spec_id: str, pid: str, x_fused: str | None = Header(default=None)):
    """This place's learning run now: `{started}`, false when nothing waits; 409 while the expert's folders are
    being learned from already."""
    if guard := _require_fused(x_fused):
        return guard
    s = _spec(spec_id)
    p = _place(s, pid)
    return {"started": place_learn.start(s, [p] if place_learn.count(s, p) else [])}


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


def _session_place(s: store.Expert, token: str):
    """`(place, refusal)` for a session token: the place whose chat it was minted for (`launch.token_place`), None
    for an expert's own sessions. A token naming a place that is gone is refused."""
    pid = launch.token_place(s.id, token)
    if not pid:
        return None, None
    p = places.get(s, pid)
    return p, None if p else _error("bad or expired session token", 403)


@router.get(P + "/{spec_id}/{server}/tools")
@_handled
def experts_session_tools(spec_id: str, server: str, token: str = Query("")):
    s, refused = _session(spec_id, token, server)
    if refused:
        return refused
    if server == tasks.SERVER:
        place, refused = _session_place(s, token)
        if refused:
            return refused
        return {"tools": tasks.mcp_tools(s, place) if place else tasks.mcp_tools(s)}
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
    # A place's chat (the token names it) starts tasks on its own: no card, on any agent (its launch spec has no
    # `ask`).
    place, refused = _session_place(s, str(body.get("token") or ""))
    if refused:
        return refused
    if server == tasks.SERVER and place is not None:
        return tasks.call(s, name, args, place=place)
    if run_id and name in _GATED.get(server, ()) and not launch.ask_card(s, run_id, f"mcp__{server}__{name}", args):
        return {"content": [{"type": "text", "text": launch.DECLINED}], "isError": True}
    if server == tasks.SERVER:
        return tasks.call(s, name, args)
    return show.call(s, name, args) if server == show.SERVER else services.call(s, server, name, args)
