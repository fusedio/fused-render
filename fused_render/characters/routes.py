"""`/api/characters*`: what the Bots page, the canvas's New task panel and a resident's tool server read and write
(docs/characters.md §9). Writes need `X-Fused: 1`. Errors are `{"error": "<sentence>"}`: 400 a bad body, 404 an
unknown bot or resident, 409 a busy one. Handlers are plain `def`s (the threadpool): they read files and run git.
"""
from __future__ import annotations

import functools
import os

from fastapi import APIRouter, Body, Header, Query

from fused_render.characters import history, inject, launch, learn, plugin, sources, store, tasks, transcripts
from fused_render.characters import home as hm
from fused_render.server.common import _error, _require_fused

router = APIRouter()
P = "/api/characters"
MEMORY_MAX = 64 * 1024


def _handled(fn):
    @functools.wraps(fn)
    def wrap(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except KeyError:
            return _error("no such bot", 404)
        except learn.Busy as e:
            return _error(str(e), 409)
        except ValueError as e:
            return _error(str(e), 400)
    return wrap


def _char(cid: str) -> store.Character:
    c = store.get(cid)
    if c is None:
        raise KeyError(cid)
    return c


def _res(rid: str) -> tuple[store.Character, store.Resident]:
    c, r = store.resident(rid)
    if r is None:
        raise KeyError(rid)
    return c, r


# --------------------------------------------------------------------- rows ---
def _last(r: store.Resident, st: dict) -> dict | None:
    sid = st["main"] or (st["folded"][-1]["session_id"] if st["folded"] else "")
    return transcripts.last_reply(transcripts.path(r.home, sid)) if sid else None


def _status(r: store.Resident) -> str:
    """idle, running, or waiting (a permission card or a question is open in its chat)."""
    runs = store.live_runs(r.home)
    if not runs:
        return "idle"
    try:
        from fused_render.claude_agent import agent_module

        agent = agent_module()
        for run in runs:
            perm = agent._perm_dir(os.path.join(agent.RUNS, str(run.get("run_id") or "")))
            names = set(os.listdir(perm)) if os.path.isdir(perm) else set()
            if any(n.endswith(".req.json") and n[:-9] + ".res.json" not in names for n in names):
                return "waiting"
    except Exception:  # noqa: BLE001 — cannot tell: it is running
        pass
    return "running"


def resident_row(c: store.Character, r: store.Resident, task_rows: list | None = None) -> dict:
    st = store.res_state(r)
    last = _last(r, st)
    try:
        newest = max((float(s.get("at") or 0) for s in st["sources"].values()), default=0.0)
    except (TypeError, ValueError):
        newest = 0.0
    return {"id": r.id, "character": c.id, "home": r.home, "key": r.key,
            "canvas": {**r.canvas, "exists": os.path.isdir(r.canvas.get("dir") or "")},
            "status": _status(r), "session_id": st["main"], "last": last,
            "updated": max(newest, float((last or {}).get("at") or 0), r.created), "created": r.created,
            "memory_lines": len(hm.fact_lines(hm.read_text(os.path.join(r.home, "memory.md")))),
            "waiting": sources.count(r), "tasks_running": tasks.running(r, task_rows)}


def _task_rows() -> list:
    try:
        from fused_render.bots import tasktools

        return tasktools.rows()
    except Exception:  # noqa: BLE001 — the listing is down: no counts
        return []


def character_row(c: store.Character, rows: list | None = None) -> dict:
    if rows is None:
        task_rows = _task_rows()
        rows = [resident_row(c, r, task_rows) for r in store.residents(c)]
    newest = max(rows, key=lambda x: float((x["last"] or {}).get("at") or 0), default=None)
    last = ({"text": newest["last"]["text"], "at": newest["last"]["at"], "canvas": newest["canvas"]["name"]}
            if newest and newest["last"] else None)
    st = store.state(c)
    return {**c.manifest(), "residents": len(rows), "running": sum(x["status"] != "idle" for x in rows),
            "waiting": sum(x["waiting"] for x in rows) + len(sources.lessons(c)),
            "learning": learn.learning(c), "last_learned": _last_learned(c),
            "updated": max([float(st.get("last_cycle") or 0)] + [x["updated"] for x in rows]), "last": last}


def _last_learned(c: store.Character) -> float:
    return next((ch["at"] for ch in history.changes(c.home, cap=50) if ch["kind"] in ("learned", "canvas")), 0.0)


def _sorted(rows: list) -> list:
    return sorted(rows, key=lambda x: (-x["updated"], x["id"]))


# --------------------------------------------------------------- characters ---
@router.get(P)
@_handled
def characters_list():
    from fused_render.characters import seed

    return {"characters": [character_row(c) for c in store.all()] if seed.on() else []}


@router.get(P + "/for")
@_handled
def characters_for(path: str = Query(default="")):
    """The bot of the canvas `path` is in, and its resident there when it has one yet."""
    from fused_render.characters import seed

    c = store.for_scope("canvas") if seed.on() else None
    canvas = store.canvas_of(path) if c else None
    if c is None or canvas is None:
        return {"character": None, "resident": None, "canvas": None}
    r = store.resident_for(c, canvas)
    # Asked by every New-task landing in a canvas, every few seconds: this canvas's row alone, so the
    # character's counts here are this canvas's, never a walk over all its residents.
    row = resident_row(c, r) if r else None
    return {"character": character_row(c, [row] if row else []), "resident": row,
            "canvas": {k: canvas[k] for k in ("env", "name", "dir")}}


# The session door and the task tool: literal paths, declared before the `/{cid}` routes.
@router.post(P + "/tools/note")
@_handled
def characters_tool_note(body: dict = Body(None), x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    body = body if isinstance(body, dict) else {}
    status, text = inject.note(body.get("run_id"), body.get("note"))
    return {"text": text} if status == 200 else _error(text, status)


def _session(rid: str, token: str, server: str):
    c, r = _res(rid)
    if not launch.check_token(rid, token):
        return c, r, _error("bad or expired session token", 403)
    if server != tasks.SERVER:
        raise ValueError("unknown server")
    return c, r, None


@router.get(P + "/residents/{rid}/{server}/tools")
@_handled
def residents_session_tools(rid: str, server: str, token: str = Query("")):
    _, r, refused = _session(rid, token, server)
    return refused or {"tools": tasks.mcp_tools(r)}


@router.post(P + "/residents/{rid}/{server}/tool")
@_handled
def residents_session_tool(rid: str, server: str, body: dict = Body(...), x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    _, r, refused = _session(rid, str(body.get("token") or ""), server)
    if refused:
        return refused
    return tasks.call(r, str(body.get("name") or ""), body.get("args") if isinstance(body.get("args"), dict) else {})


# ---------------------------------------------------------------- residents ---
@router.get(P + "/residents/{rid}")
@_handled
def residents_get(rid: str):
    c, r = _res(rid)
    return {"resident": resident_row(c, r)}


@router.delete(P + "/residents/{rid}")
@_handled
def residents_delete(rid: str, x_fused: str | None = Header(default=None)):
    """The bot leaves one canvas: its chat and that canvas's memory go to the trash folder (`.state/trash`).
    What it learned across canvases stays. A later visit to the canvas starts a new resident."""
    if guard := _require_fused(x_fused):
        return guard
    c, r = _res(rid)
    if store.live_runs(r.home) or store.res_state(r).get("run"):
        return _error("It is working in this canvas; try again when it is done.", 409)
    store.delete_resident(c, r)
    return {"ok": True}


def _chat_view(r: store.Resident) -> dict:
    st = store.res_state(r)
    return {"session_id": st["main"], "folded": st["folded"]}


@router.get(P + "/residents/{rid}/chat")
@_handled
def residents_chat(rid: str):
    return _chat_view(_res(rid)[1])


@router.post(P + "/residents/{rid}/chat/clear")
@_handled
def residents_chat_clear(rid: str, x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    _, r = _res(rid)
    if store.live_runs(r.home):
        return _error("It is working; clear the chat when it is done.", 409)
    clear_chat(r)
    return _chat_view(r)


def clear_chat(r: store.Resident) -> None:
    import time

    def fn(d):
        if d["main"]:
            d["folded"].append({"session_id": d["main"], "at": time.time()})
        d["main"] = None
    store.change_res_state(r, fn)


def record_start(key: str, session_id: str) -> None:
    """A resident's chat answered its start with `session_id` (the router's hook): it is the chat now; an earlier
    one is folded."""
    import time

    head, _, kind = str(key or "").partition(":")
    _, r = store.resident(head[4:]) if head.startswith("res-") else (None, None)
    if r is None or kind != "main" or not session_id:
        return

    def fn(d):
        if d["main"] != session_id:
            if d["main"]:
                d["folded"].append({"session_id": d["main"], "at": time.time()})
            d["main"] = session_id
    store.change_res_state(r, fn)


def main_session(key: str) -> str:
    """The recorded chat of a resident's start key ("" when none): a start that names no session continues it."""
    head, _, kind = str(key or "").partition(":")
    _, r = store.resident(head[4:]) if head.startswith("res-") else (None, None)
    return str(store.res_state(r).get("main") or "") if r is not None and kind == "main" else ""


def _memory_put(path: str, body: dict) -> str:
    text = body.get("text")
    if not isinstance(text, str) or len(text.encode("utf-8", "replace")) > MEMORY_MAX:
        raise ValueError("Memory is plain text, at most 64 KB.")
    base = body.get("base")
    with store._LOCK:   # one writer at a time with a learning run's landing (learn._merge)
        current = hm.read_text(path)
        if isinstance(base, str) and base.strip() != current.strip():
            # The editor's draft began from `base`, and the file moved on since (a learning run landed, the chat
            # wrote a line): keep both sides' lines instead of writing the draft over them.
            merged = history.merge_lines(current, base, text)
            text = merged if merged is not None else text
        hm.write_text(path, text if text.endswith("\n") or not text else text + "\n")
        return hm.read_text(path)


@router.get(P + "/residents/{rid}/memory")
@_handled
def residents_memory(rid: str):
    return {"text": hm.read_text(os.path.join(_res(rid)[1].home, "memory.md"))}


@router.put(P + "/residents/{rid}/memory")
@_handled
def residents_memory_put(rid: str, body: dict = Body(...), x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    c, r = _res(rid)
    text = _memory_put(os.path.join(r.home, "memory.md"), body)
    history.commit(c.home, f"You edited what it knows about {r.canvas.get('name')}",
                   [os.path.relpath(os.path.join(r.home, "memory.md"), c.home)])
    return {"text": text}


@router.get(P + "/residents/{rid}/waiting")
@_handled
def residents_waiting(rid: str):
    return {"items": sources.waiting(_res(rid)[1])}


@router.post(P + "/residents/{rid}/learn")
@_handled
def residents_learn(rid: str, x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    c, r = _res(rid)
    return {"started": learn.start(c, only=r.id)}


# ------------------------------------------------------------ one character ---
@router.get(P + "/{cid}")
@_handled
def characters_get(cid: str):
    c = _char(cid)
    task_rows = _task_rows()
    rows = _sorted([resident_row(c, r, task_rows) for r in store.residents(c)])
    return {"character": character_row(c, rows), "residents": rows}


@router.patch(P + "/{cid}")
@_handled
def characters_patch(cid: str, body: dict = Body(...), x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    try:
        c = store.update(_char(cid).id, **{k: body[k] for k in ("model", "effort", "enabled") if k in body})
    except store.Invalid as e:
        return _error(str(e), 400)
    return {"character": character_row(c)}


@router.post(P + "/{cid}/residents")
@_handled
def characters_resident_ensure(cid: str, body: dict = Body(...), x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    c = _char(cid)
    canvas = store.canvas_of(str(body.get("path") or ""))
    if canvas is None:
        return _error("That folder is not a canvas on this machine.", 400)
    return {"resident": resident_row(c, store.ensure_resident(c, canvas))}


@router.get(P + "/{cid}/memory")
@_handled
def characters_memory(cid: str):
    return {"text": hm.read_text(os.path.join(_char(cid).home, "memory.md"))}


@router.put(P + "/{cid}/memory")
@_handled
def characters_memory_put(cid: str, body: dict = Body(...), x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    c = _char(cid)
    text = _memory_put(os.path.join(c.home, "memory.md"), body)
    history.commit(c.home, "You edited what it knows across canvases", ["memory.md"])
    return {"text": text}


@router.get(P + "/{cid}/skills")
@_handled
def characters_skills(cid: str):
    return {"skills": plugin.skills(_char(cid))}


@router.put(P + "/{cid}/skills/{name}")
@_handled
def characters_skill_put(cid: str, name: str, body: dict = Body(...), x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    c = _char(cid)
    new = body.get("new") is True
    row = plugin.save(c, name, body.get("description") if isinstance(body.get("description"), str) else None,
                      body.get("body") if isinstance(body.get("body"), str) else None,
                      off=body["off"] if isinstance(body.get("off"), bool) else None, new=new)
    history.commit(c.home, f"You edited the skill {row['name']}", ["skills", "skills.json"])
    return {"skill": row}


@router.delete(P + "/{cid}/skills/{name}")
@_handled
def characters_skill_delete(cid: str, name: str, x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    c = _char(cid)
    plugin.delete(c, name)
    history.commit(c.home, f"You edited the skill {name} (removed)", ["skills", "skills.json"])
    return {"ok": True}


@router.get(P + "/{cid}/lessons")
@_handled
def characters_lessons(cid: str):
    return {"lessons": sources.lessons(_char(cid))}


@router.get(P + "/{cid}/changes")
@_handled
def characters_changes(cid: str):
    return {"changes": history.changes(_char(cid).home)}


@router.get(P + "/{cid}/changes/{sha}")
@_handled
def characters_change(cid: str, sha: str):
    got = history.diff(_char(cid).home, sha)
    return got if got is not None else _error("no such change", 404)


@router.post(P + "/{cid}/learn")
@_handled
def characters_learn(cid: str, x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    return {"started": learn.start(_char(cid))}


@router.post(P + "/{cid}/learn/stop")
@_handled
def characters_learn_stop(cid: str, x_fused: str | None = Header(default=None)):
    if guard := _require_fused(x_fused):
        return guard
    learn.stop(_char(cid))
    return {"ok": True}
