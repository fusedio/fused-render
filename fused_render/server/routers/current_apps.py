"""Current apps — the sidebar's desk (fused_render/current_apps.py) over HTTP.

* ``GET /api/current-apps`` — the table, by recency (top first), each row with its
  folder, name, kind (workspace / linked), entry page and whether the folder is
  still there.
* ``DELETE /api/current-apps?path=`` — take an app off the desk AND archive
  every task whose project is that folder or inside it. This is the one
  direction the desk and the tasks are still coupled (desk → tasks); the
  reverse — archiving tasks removing the app — is exactly what the redesign
  ended, so nothing here runs on an archive.

The row's right-click menu adds three more verbs, all folder-scoped:

* ``POST /api/current-apps/rename`` — rename the FOLDER on disk and settle the
  move the way an out-of-band move is settled (D548): stores repointed, Claude
  sessions carried along, `.fused/meta.json` repointed.
* ``POST /api/current-apps/read`` — mark every message of every task under the
  folder read, in one pass.
* ``POST /api/current-apps/archive`` — the DELETE's task half without its desk
  half: archive every task under the folder, keep the row.
* ``POST /api/current-apps/open`` — stamp the row opened (its ``openedAt``):
  the sidebar's green dot clears on this, not on reading the tasks.
* ``POST /api/current-apps/open-entry`` — a page opened in a tab: when it is
  an app's entry page, put the app on the desk (if it is not there) and stamp
  it opened (D1595).

Three ways onto the desk: the tasks listing (`current_apps.observe`, run inside
`tasks._task_rows`) adds the app of every new task, and

* ``POST /api/current-apps/add`` — the explorer's "Open in project" button
  puts the folder on the desk by hand before hopping to its app page. Already
  there is not an error (``added: false``): the sidebar focuses the row it
  has rather than inserting a second.

and ``open-entry`` above, an app opened on its entry page.

The GET lists by RECENCY — newest task activity under each folder, else when
it was added (`current_apps.list_apps`). There is no order verb: the drag and
its ``POST /api/current-apps/order`` went on 2026-10-23 (owner: "only by
recency, no user order, no dragging").
"""
import logging
import os
import time

from fastapi import APIRouter, Header, HTTPException, Query
from pydantic import BaseModel

from fused_render import _platform
from fused_render import current_apps, tasks_store, tasks_watch
from fused_render._view_url_codec import canonical_fs_path
from fused_render.server.common import _require_fused
from fused_render.server.routers import tasks as tasks_router

logger = logging.getLogger(__name__)

router = APIRouter()


@router.get("/api/current-apps")
def api_current_apps():
    return {"apps": current_apps.list_apps()}


def _require_folder(path: str) -> str:
    folder = canonical_fs_path(path).rstrip("/")
    if not folder:
        raise HTTPException(status_code=400, detail="missing path")
    return folder


def _folder_tasks(folder: str) -> list[dict]:
    """Every collected task whose project is `folder` or inside it — the same
    one-pass collect + `_place` the DELETE has always run, shared now by the
    read-all and archive-all verbs."""
    matched = []
    for task in tasks_router._collect().values():
        tasks_router._place(task)
        project = canonical_fs_path(task.get("project") or "")
        if project and current_apps.is_under(project, folder):
            matched.append(task)
    return matched


def _archive_folder(folder: str) -> dict:
    """Archive every task under `folder` — the gesture the DELETE has always
    run, and the whole of the archive-all verb. `_collect` is one pass over
    the transcripts and the schedule, and each task's project is what `_place`
    resolves for the listing — the same folder rule the observer used to put
    the app on the desk, so what gets archived is what the app's Tasks tab
    showed."""
    archived = 0
    cancelled = 0
    keys = set()
    # One parked scan for the whole folder: a run under this app waiting on a
    # card is stopped on the way out, as the single archive stops it.
    parked = tasks_router._parked_runs()
    for task in _folder_tasks(folder):
        n, filed, _stopped = tasks_router.archive_task(task, parked,
                                                       teardown=False)
        cancelled += n
        if filed or n:
            archived += 1
            keys.add(task["key"])
    if keys:
        tasks_watch.notify(keys)
    return {"archived": archived, "cancelled": cancelled}


@router.delete("/api/current-apps")
def api_current_apps_remove(path: str = Query(...)):
    folder = _require_folder(path)
    removed = current_apps.remove(folder)
    result = _archive_folder(folder)
    return {"ok": True, "removed": removed, **result}


class FolderPatch(BaseModel):
    path: str


@router.post("/api/current-apps/add")
def api_current_apps_add(patch: FolderPatch):
    """Put a folder on the desk. The client gates the button on the folder
    having an entry page; here the folder only has to exist — a linked or
    workspace app alike, the same breadth `list_apps` shows."""
    folder = _require_folder(patch.path)
    if not os.path.isdir(folder):
        raise HTTPException(status_code=404, detail="no such folder")
    return {"ok": True, "added": current_apps.add(folder), "path": folder}


@router.post("/api/current-apps/ensure")
def api_current_apps_ensure(patch: FolderPatch,
                            x_fused: str | None = Header(default=None)):
    """The user opened a task on `path` (the side peek): if the folder (or an
    ancestor) is an app that is not on the desk yet, put it there
    (`current_apps.ensure`, module docstring on why the doors ask). `app` is
    the desk folder or null; `added` says this call put it there; `apps` is
    the table after an add, so the caller adopts it without a second read.
    Never an error for a plain project: the door opens either way."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    project = _require_folder(patch.path)
    app, added = current_apps.ensure(project)
    return {"ok": True, "app": app, "added": added,
            "apps": current_apps.list_apps() if added else None}


@router.post("/api/current-apps/open")
def api_current_apps_open(patch: FolderPatch):
    """The user opened the app: stamp the row's ``openedAt`` with the server
    clock (`current_apps.mark_opened`). This is what clears the sidebar's green
    dot — the app's own unread state, judged against its tasks' `last_active`
    on the same clock — and it touches no task: reading is the tasks' verb
    (``/read`` above), opening is the desk's. A path not on the desk answers
    ``opened: false`` rather than an error; there is no dot to clear.

    Plain wall clock, and nothing read off the tasks: the flag is recomputed
    by `current_apps.observe` on the next listing against each task's
    ``happened_at`` (tasks._row), which is when something actually ran — the
    one clock that is comparable with an open. The listing's `last_active` is
    NOT that clock (it keeps a due time for sorting), which is why nothing here
    reads it."""
    folder = _require_folder(patch.path)
    at = time.time()
    opened = current_apps.mark_opened(folder, at)
    # The table as it stands after the stamp rides along, so the client can
    # adopt it in the same tick it lifts its optimistic cover — no second read
    # that a fetch already in flight could overtake (Bugbot, 2026-09-07).
    return {"ok": True, "opened": opened, "opened_at": at, "apps": current_apps.list_apps()}


@router.post("/api/current-apps/open-entry")
def api_current_apps_open_entry(patch: FolderPatch,
                                x_fused: str | None = Header(default=None)):
    """A page was opened in a tab (the workspace host's open stamp,
    workspace-lib `deskOpenStamp`): when ``path`` is its folder's ENTRY page
    the app was opened — on the desk if it was not (born opened, as ``/add``
    puts it there) and stamped opened, as ``/open`` does (D1595: a quick
    link opens an app on its entry page, and the rail's Recent must list it).
    The client cannot tell an entry page of an app off the desk from any
    other ``.html``, so it asks and this decides: any other page answers
    ``opened: false`` and changes nothing. ``apps`` is the table after a
    change, as ``/open`` answers it."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    # An absolute path only: a relative one would resolve against the
    # server's cwd, which no page means.
    if not os.path.isabs(patch.path):
        raise HTTPException(status_code=400, detail="path must be absolute")
    page = _require_folder(patch.path)
    at = time.time()
    app, added = current_apps.open_entry(page, at)
    if app is None:
        return {"ok": True, "opened": False, "app": None, "added": False,
                "opened_at": None, "apps": None}
    return {"ok": True, "opened": True, "app": app, "added": added,
            "opened_at": at, "apps": current_apps.list_apps()}


@router.post("/api/current-apps/archive")
def api_current_apps_archive(patch: FolderPatch):
    """The cross's task half without its desk half: archive every task under
    the folder, keep the row."""
    folder = _require_folder(patch.path)
    return {"ok": True, **_archive_folder(folder)}


@router.post("/api/current-apps/read")
def api_current_apps_read(patch: FolderPatch):
    """Mark every message of every task under the folder read — the row's
    green dot, cleared as one gesture. The per-task body is
    `tasks._read_whole_task`'s, inlined over ONE collect rather than one per
    task: ids come from the messages unread right now, so nothing pending is
    swept in."""
    folder = _require_folder(patch.path)
    now = time.time()
    marked = 0
    keys = set()
    for task in _folder_tasks(folder):
        messages = tasks_router._thread(task, tasks_store.read_state(), now)
        unread_ids = [m["message_id"] for m in messages if m["unread"]]
        if not unread_ids:
            continue
        tasks_store.mark_read_many(task["key"], unread_ids)
        marked += len(unread_ids)
        keys.add(task["key"])
    if keys:
        tasks_watch.notify(keys)
    return {"ok": True, "marked": marked, "tasks": len(keys)}


class RenamePatch(BaseModel):
    path: str
    name: str


@router.post("/api/current-apps/rename")
def api_current_apps_rename(patch: RenamePatch):
    """Rename the app's FOLDER on disk, then settle the move exactly as an
    out-of-band move is settled (D548, app_fused_dir): the server's stores are
    repointed (the desk row included) and the folder's Claude sessions are
    carried to the new path. When the folder carries a `.fused/meta.json`
    witnessing the old path, `ensure` runs the whole settlement itself;
    otherwise the two halves are run directly. A live session in the folder is
    left pending, retried on the next open — rename never blocks on it."""
    folder = _require_folder(patch.path)
    name = patch.name.strip()
    if not name or name in (".", "..") or "/" in name or "\\" in name:
        raise HTTPException(status_code=400, detail="invalid name")
    if not os.path.isdir(folder):
        raise HTTPException(status_code=404, detail="no such folder")
    state = current_apps.read_state()
    if not any(a["path"] == folder for a in state["apps"]):
        raise HTTPException(status_code=404, detail="not a current app")
    new = canonical_fs_path(
        os.path.join(os.path.dirname(folder), name)).rstrip("/")
    if new == folder:
        return {"ok": True, "path": folder}
    # Case-only renames (foo -> Foo) pass the exists check on a
    # case-insensitive filesystem; os.rename handles them fine.
    if os.path.normcase(new) != os.path.normcase(folder) and os.path.exists(new):
        raise HTTPException(status_code=409, detail="a folder with that name "
                            "already exists")
    from fused_render import app_fused_dir, app_state_move, claude_session_move

    # Witness the OLD path before the move: `ensure` writes `.fused/meta.json`
    # recording it (a no-op when one exists), so after the rename the settle
    # below runs through `_after_move`'s full machinery — including recording
    # a live session as PENDING so the next open retries it. Settling by hand
    # has no place to keep that list.
    app_fused_dir.ensure(folder)
    try:
        _platform.rename(folder, new)
    except OSError as e:
        raise HTTPException(status_code=400, detail=f"rename failed: {e}")
    recorded = app_fused_dir.recorded_app_dir(new)
    if recorded and canonical_fs_path(
            os.path.abspath(recorded)).rstrip("/") == folder:
        # The witness fired: ensure settles the move — stores, sessions, meta.
        app_fused_dir.ensure(new)
    else:
        # No witness could be written (read-only folder): settle
        # best-effort. No meta means nowhere to record a pending live session,
        # the same standing an out-of-band move of such a folder has.
        app_state_move.rewrite_stores(folder, new)
        claude_session_move.relocate(folder, new)
    # The moved chats are on disk under the new path; tell every open listing
    # to reload (same call `fs_mutate._fs_rename` makes — see the note there).
    # Best effort, like there: the rename is done and must answer OK, and a
    # listing that is late is a lesser thing than a move reported as failed.
    try:
        tasks_watch.notify_all()
    except Exception:
        logger.warning("rename %s -> %s: tasks listing not notified",
                       folder, new, exc_info=True)
    return {"ok": True, "path": new}
