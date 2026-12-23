"""`/launcher` and GET /api/launcher?q= — the launcher's page and search
(fused_render/launcher.py).

The panel's page (`/launcher`, a Vite page: frontend/launcher.html →
shell-dist/launcher.html, hosted by launcher_panel.py) asks the search per
keystroke (apps, files from the local index, and objects from the
S3 bucket indexes). ``running`` comes from the window manager through
`launcher.native_hooks["open_keys"]` — a plain attribute read, safe from
this thread — and is empty wherever there are no windows. The settings are
part of `/api/prefs` (shell/prefs.py: `launcher_hotkey`), not a route of
their own.
"""
import logging
import math
import os
from concurrent.futures import ThreadPoolExecutor

from fastapi import APIRouter, Body, Header, Query
from fastapi.responses import FileResponse, PlainTextResponse

from fused_render import launcher
from fused_render.server.common import STATIC_DIR, _error, _require_fused

router = APIRouter()
logger = logging.getLogger(__name__)


@router.get("/launcher")
def launcher_page():
    page = os.path.join(STATIC_DIR, "shell-dist", "launcher.html")
    if not os.path.isfile(page):
        return PlainTextResponse(
            "launcher page not built (frontend/launcher.html → shell-dist/launcher.html); "
            "run: cd frontend && npm run build", status_code=503)
    return FileResponse(page, headers={"Cache-Control": "no-store"})


def _running() -> set[str]:
    hook = launcher.native_hooks.get("open_keys")
    if hook is None:
        return set()
    try:
        return set(hook())
    except Exception:  # noqa: BLE001 — a dot is not worth a failed search
        return set()


@router.post("/api/launcher/suspend")
def api_launcher_suspend(body: dict = Body(default={}),
                         x_fused: str | None = Header(default=None)):
    """Preferences is recording a shortcut (``{"on": true}``): the app
    unbinds the live launcher shortcut until ``{"on": false}``, so
    the keys being pressed reach the recorder. An in-app search (SPEC §57)
    holds them the same way while it is up, naming itself (``"holder"``) and
    re-asserting: the shortcuts come back only when the last hold goes
    (`launcher.suspend_hold`). A no-op with no panel."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    on = body.get("on")
    if not isinstance(on, bool):
        return _error("'on' must be a boolean")
    holder = body.get("holder")
    if holder is not None and (not isinstance(holder, str) or not holder or len(holder) > 128):
        return _error("'holder' must be a non-empty string")
    suspended = launcher.suspend_hold(holder, on)
    hook = launcher.native_hooks.get("suspend")
    return {"ok": True, "suspended": suspended if hook is not None else False}


def _anchor(body: dict) -> dict | None:
    """``{"anchor": {"left", "top"}}`` — CSS px in the asking window's web
    view: the rail's left edge and the door's top. Anything else is no
    anchor (the panel takes its usual place)."""
    a = body.get("anchor")
    if not isinstance(a, dict):
        return None
    # JSON true/false are ints to `float` (CodeRabbit on #2201): not a place.
    if isinstance(a.get("left"), bool) or isinstance(a.get("top"), bool):
        return None
    try:
        left, top = float(a.get("left")), float(a.get("top"))
    except (TypeError, ValueError, OverflowError):
        return None
    if not (math.isfinite(left) and math.isfinite(top)):
        return None
    return {"left": left, "top": top}


@router.post("/api/launcher/show")
def api_launcher_show(body: dict = Body(default={}),
                      x_fused: str | None = Header(default=None)):
    """Show the launcher panel — the Claude rail's Search door (ClaudeRail),
    the same as the ⌥Space shortcut or the Dock's "Search Apps…", except
    that with an ``anchor`` the panel stands beside the rail like a window A
    card (launcher.beside_frame) instead of mid-screen. The hook hops to the
    main thread itself. 404 where this process has no panel (`/api/config`
    ``launcher_available`` is false there, so no door asks)."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    hook = launcher.native_hooks.get("show")
    if hook is None:
        return _error("no launcher panel in this process", status=404)
    hook(_anchor(body))
    return {"ok": True}


@router.get("/api/launcher/shown")
def api_launcher_shown():
    """Whether the launcher panel stands right now — the Claude rail's Search
    door wears its open state while it does (ClaudeRail). ``false`` where
    this process has no panel."""
    hook = launcher.native_hooks.get("is_shown")
    try:
        return {"shown": bool(hook()) if hook is not None else False}
    except Exception:  # noqa: BLE001 — a dead panel is a closed one
        return {"shown": False}


#: The bucket search and the task match run beside the app and file searches
#: rather than after them, so a keystroke pays for the slowest, not their sum.
_remote_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="launcher-remote")


def _task_rows(q: str, limit: int | None = None) -> list[dict]:
    """The Tasks group (`launcher.task_results`) over the Tasks listing. A
    listing that cannot be read is no tasks, never a failed search."""
    try:
        from fused_render.server.routers import tasks as tasks_router

        rows = tasks_router.launcher_task_rows()
        return (launcher.task_results(q, rows) if limit is None
                else launcher.task_results(q, rows, limit))
    except Exception:  # noqa: BLE001 — see docstring
        logger.debug("launcher task rows failed", exc_info=True)
        return []


def _recent_task_rows(limit: int) -> list[dict]:
    """The ``limit`` most recently active tasks as launcher task rows (the
    shape `launcher.task_results` emits), newest first by the listing's
    ``last_active`` (``started`` when a task never ran). An unreadable
    listing is no tasks."""
    try:
        from fused_render.server.routers import tasks as tasks_router

        rows = [r for r in tasks_router.launcher_task_rows()
                if isinstance(r, dict) and r.get("key") and r.get("kind") != "draft"]

        def at(r: dict) -> float:
            try:
                return float(r.get("last_active") or r.get("started") or 0)
            except (TypeError, ValueError):
                return 0.0

        rows.sort(key=at, reverse=True)
        return launcher.task_rows_for(rows[:limit])
    except Exception:  # noqa: BLE001 — see docstring
        logger.debug("recent task rows failed", exc_info=True)
        return []


def _sized(rows: list[dict]) -> list[dict]:
    """Every file/folder row says its ``size`` (None where the source has none)."""
    for r in rows:
        if r.get("kind") in ("file", "folder"):
            r.setdefault("size", None)
    return rows


_RECENT_KEY = {"app": "apps", "canvas": "canvases", "file": "files", "task": "tasks"}


def _no_shell_row(rows: list[dict]) -> list[dict]:
    """Cmd+K has no "Open the shell" row (D1665): the Home page is an ordinary
    page row there. Nor a "Fused Bot" row: the Bots page is one too."""
    return [r for r in rows if r.get("kind") not in ("home", "bots")]


def _typed_reply(q: str, type_: str, pasted: dict | None, palette: bool) -> dict:
    """One group on its own (``type`` = file/app/canvas/task/bot/s3); the rest
    empty. Nothing typed → nothing searched."""
    reply: dict = {"query": q, "apps": [], "bots": [], "tasks": [], "files": [],
                   "files_reason": "", "remote": []}
    if type_ == "page":  # the Pages filter: every page for no text (the list's own order), else ranked
        reply["pages"] = launcher.page_results(q, limit=len(launcher.page_rows()))
        return reply
    if not q.strip():
        key = _RECENT_KEY.get(type_)
        if palette and key:
            # A chip with nothing typed lists that type's recents (only that list is read); apps and canvases list the whole type, recents first (D1667).
            reply["recents"] = launcher.palette_recents(
                launcher.PALETTE_FILTER_RECENTS, only=key,
                tasks=_recent_task_rows(launcher.PALETTE_FILTER_RECENTS) if key == "tasks" else None)
            if key in ("apps", "canvases"):
                reply["recents"][key] = launcher.filter_all(key)
            elif not reply["recents"][key]:
                reply["recents"][key] = launcher.filter_fallback(key)
        elif palette and type_ == "bot":
            reply["bots"] = launcher.filter_all("bots")
        return reply
    if type_ in ("file", "") and pasted is not None:
        reply["files"] = [pasted]
        if type_ == "file":
            reply["files_total"] = 1  # the one row, nothing more
            reply["files_more"] = False
    elif type_ == "file":
        found = launcher.file_results(q, limit=launcher.FILE_FILTER_RESULTS, exclude=(),
                                      total=True, sizes=True)
        reply["files"] = found["files"]
        reply["files_reason"] = found["reason"]
        reply["files_total"] = found.get("total", len(found["files"]))
        reply["files_more"] = bool(found.get("more", False))
    elif type_ in ("app", "canvas"):
        reply["apps"] = launcher.filtered_apps(q, type_, _running())
        if palette:
            reply["apps"] = _no_shell_row(reply["apps"])
    elif type_ == "task":
        reply["tasks"] = _task_rows(q, 20)
    elif type_ == "bot":
        reply["bots"] = launcher.bot_results(q, limit=20)
    elif type_ == "s3":
        reply["remote"] = launcher.remote_results(q, limit=20)
    if palette:
        _sized(reply["files"])
    return reply


def _no_site_files(rows: list) -> list:
    """The address field never lists a browser profile's site (its folder, or
    an old site file; D1743, D1816, SPEC BT-17): a site is offered by its
    profile's own history rows, and a site of another profile would break "a
    Work tab never suggests a Personal page"."""
    from fused_render.shell import browser_profiles

    def site(r) -> bool:
        path = str(r.get("path") or "")
        if r.get("kind") == "file":
            return path.lower().endswith(".fusedsite")
        return r.get("kind") == "folder" and browser_profiles.is_site_folder(path)
    return [r for r in rows if not (isinstance(r, dict) and site(r))]


def _address_reply(q: str) -> dict:
    """``view=address``: the browser tab's address field (SPEC §58 BT-14,
    D1740), asked per keystroke, so only the cheap local searches run: apps
    and indexed files, ranked into ``mixed`` — no buckets, tasks, bots or
    pages. A pasted path is its one row; nothing typed lists the palette's
    recents without tasks, and ``apps``: EVERY app and canvas as Cmd+K names
    and draws it (`launcher.registry`: title, icon, url, path), so the field
    ranks them on each key with no wait and the same name as Cmd+K."""
    if not q.strip():
        apps = [r for r in launcher.registry(_running()) if r.get("kind") in ("app", "appfile", "canvas")]
        recents = launcher.palette_recents(tasks=[])
        if isinstance(recents.get("files"), list):
            recents["files"] = _no_site_files(recents["files"])
        return {"query": q, "apps": apps, "files": [], "recents": recents}
    pasted = launcher.path_row(q)
    if pasted is not None:
        rows = _no_site_files([pasted])
        return {"query": q, "apps": [], "files": rows, "files_reason": "", "mixed": rows}
    apps = _no_shell_row(launcher.results(q, _running()))
    files = launcher.file_results(q, exclude=[a["path"] for a in apps if a.get("path")])
    found = _no_site_files(files["files"])
    launcher.stamp_file_recency(found)
    mixed = launcher.mixed_rank(q, {"apps": apps, "bots": [], "tasks": [], "files": found,
                                    "remote": [], "pages": []})
    return {"query": q, "apps": apps, "files": found, "files_reason": files["reason"],
            "mixed": mixed}


@router.get("/api/launcher")
def api_launcher(q: str = Query(default=""), type: str = Query(default=""),
                 view: str = Query(default="")):
    """``apps`` as before; for a non-empty query ``bots`` (bots and experts,
    `launcher.bot_results`), ``tasks`` (`launcher.task_results`), ``files``
    (and the index's coverage ``reason`` when it had none to give) and
    ``remote`` (S3 bucket rows, `launcher.remote_results`). Sync on purpose:
    the index queries block, and FastAPI runs a plain ``def`` in its
    threadpool. A query that is a path on disk (`launcher.path_row`) is not
    searched: its one row, to open it.

    ``type`` (file/app/canvas/task/bot/s3; anything else is ignored) searches
    that one group only, more deeply, the others empty; with no query nothing
    is searched. ``type=page`` (``view=palette`` only) is Cmd+K's Pages filter:
    ``pages``, every page for no query, else the matching ones best first. ``view=palette`` (Cmd+K only) adds ``recents`` for an empty
    query (`launcher.palette_recents`) and ``mixed`` — one ranked list
    (`launcher.mixed_rank`) — for a typed one, and ``size`` on file rows.

    ``view=address`` (the browser tab's address field, BT-14, D1740; ``type``
    ignored) is `_address_reply`: typed → ``{query, apps, files,
    files_reason, mixed}`` from apps and local files alone; a pasted path →
    the same keys with that one row; empty → ``{query, apps, files: [],
    recents}``: every app and canvas (`launcher.registry`) and
    `launcher.palette_recents` without tasks."""
    if view == "address":
        return _address_reply(q)
    # Cmd+K is a palette (D1653): ``view=palette`` swaps the native list for recents + one ranked list.
    # It searches tasks like the native page, and its empty state lists recent ones (D1664, which amends D1654).
    palette = view == "palette"
    type_ = type if type in launcher.FILTER_TYPES and (palette or type != "page") else ""
    pasted = launcher.path_row(q)
    if type_:
        return _typed_reply(q, type_, pasted, palette)
    if pasted is not None:
        reply = {"query": q, "apps": [], "bots": [], "tasks": [], "files": [pasted],
                 "files_reason": "", "remote": []}
        if palette:
            _sized(reply["files"])
            reply["mixed"] = [pasted]
        return reply
    typed = bool(q.strip())
    remote = _remote_pool.submit(launcher.remote_results, q) if typed else None
    tasks = _remote_pool.submit(_task_rows, q) if typed else None
    apps = launcher.results(q, _running())
    if palette:
        apps = _no_shell_row(apps)
    bots = launcher.bot_results(q)
    # The palette's one mixed list takes up to 20 files; the rest ride along.
    files = launcher.file_results(q, exclude=[a["path"] for a in apps if a.get("path")],
                                  **({"limit": launcher.FILE_FILTER_RESULTS, "sizes": True}
                                     if palette else {}))
    try:
        remote_rows = remote.result() if remote is not None else []
    except Exception:  # noqa: BLE001 — remote_results never raises; belt and braces
        remote_rows = []
    try:
        task_rows = tasks.result() if tasks is not None else []
    except Exception:  # noqa: BLE001 — _task_rows never raises; belt and braces
        task_rows = []
    reply = {"query": q, "apps": apps, "bots": bots, "tasks": task_rows, "files": files["files"],
             "files_reason": files["reason"], "remote": remote_rows}
    if palette:
        if typed:
            launcher.stamp_file_recency(files["files"])
            pages = launcher.page_results(q, launcher.PAGE_MIXED_RESULTS, fuzzy=False)
            reply["mixed"] = launcher.mixed_rank(
                q, {"apps": apps, "bots": bots, "tasks": task_rows, "files": files["files"],
                    "remote": remote_rows, "pages": pages})
            _sized(reply["mixed"])
        else:
            reply["recents"] = launcher.palette_recents(tasks=_recent_task_rows(launcher.PALETTE_RECENTS))
    return reply
