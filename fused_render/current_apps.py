"""Current apps: the apps on the user's desk, as a STORE of their own.

``~/.fused-render/current_apps.json``::

    {"order": "top_first",
     "apps": [{"path": "/Users/me/Fused/local/foo", "addedAt": "<iso>",
               "openedAt": <epoch>, "unread": <bool>}],
     "seen": ["<task key>", ...]}

The sidebar's "Current apps" section (D487) used to DERIVE this list from the
task pulse — an app was current while any task under it was not archived, and
archiving the last task made the row vanish. That coupled two different
questions: "what is on my desk" and "what is filed". The owner's redesign
(2026-08-26) makes the desk its own table with these rules:

* A NEW task adds its app to the table if the app is not already there
  (`observe`, run inside the tasks listing so it sees every task on the
  machine, however it was started — chat, schedule, CLI).
* OPENING a task adds its app too (`ensure`, POST /api/current-apps/ensure —
  the task side peek calls it on mount; NOT the app page: an app the user
  took off the desk must stay off when its page is opened from a Recent or
  a link, as it always did). `observe` sees a task ONCE, and a task that MAKES the app — a Bots
  build (bots/bot.py `build`), "make me an app in this empty folder" — is
  first listed while the folder is still empty, so the one look finds no app
  and the folder never reached the desk: no sidebar row, no preview in the
  peek (shell/peek-preview.ts reads this table and only this table). The
  owner (2026-10-21) put the check where it is needed instead of a watch on
  the listing: the thing is re-asked at the door the user walks through, and
  an app whose tasks you never open is not on your desk yet. An archived
  task's door does not add (removing an app archives its tasks; opening one
  of those must not bring the app back).
* Nothing removes an app automatically. Archive every task under it and the
  row stays; the table grows through tasks — and through the explorer's
  "Open in project" button (`add`, POST /api/current-apps/add), which puts
  the folder on the desk before opening its app page.
* OPENING AN APP ON ITS ENTRY PAGE adds it too (`open_entry`, POST
  /api/current-apps/open-entry; owner, 2026-12-06, D1595): every quick link
  to an app now opens its entry page in the explorer rather than its app
  page, and an app opened that way must reach the rail's Recent even when it
  never was on the desk. This is the one door where an app the user took off
  the desk comes back by being opened — the app PAGE still does not add.
* Removing an app (the row's cross, DELETE /api/current-apps) ARCHIVES every
  task under it as a side effect — the one place the coupling still runs, and
  it runs desk → tasks, not the other way.
* Every kind of app counts — `~/Fused/local`, `~/Fused/showcase`, any folder
  under the workspace with a declared page (`app_listing.app_entry`, the same
  marker the /apps hub trusts, D301), and LINKED apps: folders anywhere on
  disk in the registered-apps registry (registered_apps.py). A task on a
  folder that is none of those is a project, not an app, and adds nothing.

"New" is decided against `seen`: the task keys the observer has already looked
at. A key it has not seen before is a new task. The first observe ever (no
file) therefore seeds the desk with every app that has a non-archived task —
the migration of what the derived section showed, widened from `local/` to all
app kinds. `seen` is pruned to the keys still listed, so it is bounded by the
machine's transcripts and a deleted task's key does not live here forever.

The desk is listed BY RECENCY (owner, 2026-10-23): `list_apps` sorts the rows
on their newest task activity (``activeAt``, recomputed by `observe` from the
``happened_at`` of the tasks under each folder), falling back to ``addedAt``
for a row with no tasks, newest first. Nothing is dragged and no user order is
kept — a server-held drag order (D1386, `set_order`, POST
/api/current-apps/order) existed from 2026-10-18 to 2026-10-23 and was
removed with the drag. The stored array is still newest-added first (`add`
and `observe` insert at index 0), which is the tiebreak.

The file used to be ADDED order (oldest first, `append`). A file without the
``"order": "top_first"`` stamp is that legacy layout and is read REVERSED, so
the tiebreak keeps newest on top; `write_state` writes the stamp, so the first
write after the upgrade settles the file. The two outside writers that edit
this file in place (`app_state_move`, `app_state_remove`) keep whatever
top-level keys they found, stamp included, and never reorder.

Paths are stored CANONICAL (forward-slash, `_view_url_codec.canonical_fs_path`)
— the form a task row's `project` already has, so the containment test is
plain string work on one spelling. Everything degrades: a corrupt file reads
as empty, a folder that vanished is listed with ``exists: false`` (the row is
the user's to remove — a table that prunes itself is the coupling this module
exists to end).
"""
import os
import threading
from datetime import datetime, timezone

from fused_render import app_listing, registered_apps
from fused_render._view_url_codec import canonical_fs_path
from fused_render.index.ignore import MountGuard
from fused_render.shell import storage

FILENAME = "current_apps.json"

#: The stamp that says `apps` is top-first display order (module docstring).
ORDER_STAMP = "top_first"

# Serialises every read-modify-write of the file in this process: the listing
# (`observe`) and the one-off gestures (`add`, `remove`, `mark_opened`) all
# rewrite the whole file, and a gesture that read the desk just before an
# `observe` pass inserted a new app would otherwise write that app away — and
# `observe` never re-adds it, because its task key is already `seen`.
# Re-entrant so a mutator may call `read_state` under it.
_LOCK = threading.RLock()


def _path() -> str:
    return os.path.join(storage.home_dir(), FILENAME)


def read_state() -> dict:
    """The store, shape-checked: ``{"apps": [...], "seen": [...]}`` with every
    app a dict carrying a string ``path``, ``apps`` top first. Missing or
    corrupt reads as empty; an unstamped (legacy, oldest-first) file reads
    reversed — see the module docstring."""
    data = storage.read_json(_path())
    if not isinstance(data, dict):
        return {"apps": [], "seen": []}
    apps = data.get("apps")
    seen = data.get("seen")
    apps = [
        a for a in (apps if isinstance(apps, list) else [])
        if isinstance(a, dict) and isinstance(a.get("path"), str) and a["path"]
    ]
    if data.get("order") != ORDER_STAMP:
        apps.reverse()
    return {
        "apps": apps,
        "seen": [k for k in (seen if isinstance(seen, list) else []) if isinstance(k, str)],
    }


def write_state(state: dict) -> None:
    """Write the store, always stamped top-first (`state["apps"]` must be in
    display order — what `read_state` hands back)."""
    storage.write_json(_path(), {"order": ORDER_STAMP, "apps": state["apps"],
                                 "seen": state["seen"]})


def is_under(project: str, folder: str) -> bool:
    """Is `project` `folder` or inside it — exact on the folder boundary, so
    `foo` never claims `foo2`. Both arguments canonical."""
    return project == folder or project.startswith(folder.rstrip("/") + "/")


def _workspace_root() -> str:
    from fused_render.shell.seed import fused_dir

    return canonical_fs_path(os.path.abspath(fused_dir())).rstrip("/")


def app_dir_for(project: str) -> str | None:
    """The app folder a task's project belongs to, canonical, or None.

    Two sources, in order:

    1. The registered-apps registry — a linked app whose folder is the project
       or an ancestor of it. Registry first because a registered folder can sit
       anywhere, and "anywhere" includes nothing the workspace rule below would
       find.
    2. The workspace: climb from the project towards the workspace root and
       take the FIRST folder with a declared page — a task on `foo/sub` belongs
       to `foo` when `foo` is the app. The root itself is never an app (a task
       on `~/Fused/local` is a task on a shelf).

    Guarded before any syscall: a project on a wedged mount answers None
    rather than blocking the tasks listing."""
    if not project or not os.path.isabs(project):
        return None
    project = canonical_fs_path(os.path.abspath(project)).rstrip("/") or "/"
    for e in registered_apps.read_entries():
        folder = canonical_fs_path(os.path.abspath(e["path"])).rstrip("/")
        if folder and is_under(project, folder):
            return folder
    # A canvas CLONE (`~/Fused/canvas/<env>/user/<name>`), or a node file in it:
    # the clone is the project (the sidebar's Canvases section, 2026-10-20).
    # Before the workspace climb — a clone declares no page, so the climb
    # would answer None, and a clone is under the workspace root.
    from fused_render.canvases import clone_dir_for

    clone = clone_dir_for(project)
    if clone is not None:
        return canonical_fs_path(clone[2]).rstrip("/")
    root = _workspace_root()
    if not is_under(project, root) or project == root:
        return None
    if MountGuard().blocks(project):
        return None
    folder = project
    while folder != root and len(folder) > len(root):
        try:
            if os.path.isdir(folder) and app_listing.app_entry(folder) is not None:
                return folder
        except OSError:
            return None
        parent = folder.rsplit("/", 1)[0]
        if parent == folder or not parent:
            break
        folder = parent
    return None


# ---- the unread dot ----------------------------------------------------------
#
# Each desk row carries its OWN unread state (owner, 2026-09-07): ``unread`` is
# true when a task under the folder FINISHED since the user last opened the app
# AND that task still has something unread. Opening the app clears it; so does
# reading the task anywhere — the Tasks page, the rail, the chat (owner,
# 2026-11-11: "they should clear everywhere and should be one state only").
# Before 2026-11-11 the dot ignored the task's read state on purpose, and a
# task read in the peek left the desk's dot lit until the app was opened: the
# one mark on the screen that said "unread" about a task nothing else did.
# Opening the app still leaves the task's messages unread (one direction only:
# the desk never writes the task's read marks).
#
# Two facts per row, both here, both the server's:
#
# * ``openedAt`` — epoch of the last open (`mark_opened`, POST
#   /api/current-apps/open). 0.0 for a row a task put on the desk (`observe`):
#   never opened, so the completion that put it there lights it. `add` (the
#   explorer's "Open in project", which navigates there at once) stamps now.
# * ``unread`` — RECOMPUTED on every `observe` pass, never incremented: any task
#   row under the folder that is not running or archived and whose
#   ``happened_at`` (tasks._row: the newest thing that actually ran or was
#   written, never a due time or a creation stamp) is later than ``openedAt``.
#   A recomputation rather than a transition detector because `observe` sees
#   snapshots per poll: a rerun that starts and ends between two polls shows no
#   transition, and a recurring task goes in_progress → upcoming without ever
#   touching Done. Comparing clocks catches both, and is idempotent — a missed
#   poll costs nothing, the next one gets the same answer.
#
# Running rows are left out so the flag means "finished", not "active": while a
# run is in flight the row wears the running dot (yellow outranks green, the
# Tasks rule), and the moment it ends the next pass lights the green.

# The lanes whose rows do NOT count as finished work. Every other status —
# `done`, `blocked` (a failed run has happened), `upcoming` (a recurring task
# whose last run finished and whose next is on the books) — does.
_NOT_FINISHED = frozenset({"in_progress", "needs_attention", "archived"})


# ONE PASS OVER THE ROWS, THEN ONE OVER THE FOLDERS THEY SIT IN (D1610). Both
# questions used to be asked of every row for every app — 60 apps × 1,700 rows
# on the owner's machine, twice, on every listing build. Tasks sit in a few
# hundred folders, so `_project_facts` answers both per folder and `_app_facts`
# joins an app to the folders under it.
_NEVER = float("-inf")


def _project_facts(rows: list[dict]) -> dict[str, tuple[float, float]]:
    """`project -> (unread_at, active_at)`: the newest ``happened_at`` of a
    finished task there that is still unread (`_NEVER` for none), and the
    newest of any task there that is not archived (0.0 for none)."""
    facts: dict[str, tuple[float, float]] = {}
    for row in rows:
        project = str(row.get("project") or "")
        if not project:
            continue
        status = row.get("status")
        unread_at, active_at = facts.get(project, (_NEVER, 0.0))
        if status not in _NOT_FINISHED:
            # ...and the task itself must still be unread: a task read in the
            # peek, the rail or the chat clears every mark for it at once (the
            # row's `unread` is the listing's own count, tasks._row). A row that
            # carries no count at all (an older caller) keeps the old rule.
            count = row.get("unread")
            if not (isinstance(count, (int, float)) and not isinstance(count, bool)
                    and count <= 0):
                unread_at = max(unread_at, float(row.get("happened_at") or 0.0))
        if status != "archived":
            active_at = max(active_at, float(row.get("happened_at") or 0.0))
        facts[project] = (unread_at, active_at)
    return facts


# ---- recency ------------------------------------------------------------------
#
# ``activeAt`` — the newest ``happened_at`` of any task under the folder that is
# not archived (a running task counts: it is the most recent thing happening).
# Recomputed on every `observe` pass like ``unread``, and it is what `list_apps`
# sorts on (owner, 2026-10-23: the sidebar lists by recency, no user order).
# Archived rows are left out so hiding an app's tasks lets it sink; the row
# then falls back to ``addedAt``. 0.0 when no task under the folder has
# happened yet (a form never submitted carries ``happened_at`` 0.0 too).


def _app_facts(folder: str, opened_at: float,
               facts: dict[str, tuple[float, float]]) -> tuple[bool, float]:
    """`(unread, activeAt)` for the app at `folder`: is a finished, unread
    task under it newer than the app's last open, and when the newest
    non-archived task under it happened."""
    unread = False
    newest = 0.0
    for project, (unread_at, active_at) in facts.items():
        if not is_under(project, folder):
            continue
        if unread_at > opened_at:
            unread = True
        newest = max(newest, active_at)
    return unread, newest


def observe(rows: list[dict]) -> None:
    """Look at every task row once: a key not seen before is a new task, and a
    new task that is not archived adds its app. Then recompute every row's
    ``unread`` (see the section comment above). Called from the tasks listing,
    so the listing's own response already reflects the add. Writes only when
    something changed — an idle poll must not rewrite the file."""
    with _LOCK:
        _observe_locked(rows)


def _observe_locked(rows: list[dict]) -> None:
    state = read_state()
    seen = set(state["seen"])
    known = {a["path"] for a in state["apps"]}
    changed = False
    now = None
    live_keys: set[str] = set()
    # Rows from before the stamp shipped have no ``openedAt``. Stamp them NOW,
    # once: the quiet upgrade — nothing already on the desk lights until a task
    # finishes under it from here on (the alternative, 0.0, would light every
    # app with any finished task, which is most of them).
    for a in state["apps"]:
        if not isinstance(a.get("openedAt"), (int, float)):
            a["openedAt"] = _now_epoch()
            changed = True
    # OLDEST activity first: `_task_rows` sorts newest first, and every new
    # app is inserted at the TOP (index 0 — the table is display order, D1386).
    # Walking oldest → newest and inserting each at 0 leaves the newest on top;
    # walking the listing as given would seed a first-run desk — or any pass
    # that adds several apps — oldest on top, inverted (Bugbot on #867).
    for row in reversed(rows):
        key = str(row.get("key") or "")
        if not key:
            continue
        live_keys.add(key)
        if key in seen:
            continue
        seen.add(key)
        changed = True
        if row.get("status") == "archived":
            continue
        folder = app_dir_for(str(row.get("project") or ""))
        if folder is None or folder in known:
            continue
        now = now or datetime.now(timezone.utc).isoformat()
        # Never opened: the task that put it here lights it once it finishes.
        state["apps"].insert(0, {"path": folder, "addedAt": now, "openedAt": 0.0})
        known.add(folder)
    facts = _project_facts(rows)
    for a in state["apps"]:
        flag, active = _app_facts(a["path"], float(a["openedAt"]), facts)
        if a.get("unread") is not flag:
            a["unread"] = flag
            changed = True
        if a.get("activeAt") != active:
            a["activeAt"] = active
            changed = True
    pruned = seen & live_keys
    if changed or pruned != set(state["seen"]):
        state["seen"] = sorted(pruned)
        write_state(state)


def _now_epoch() -> float:
    return datetime.now(timezone.utc).timestamp()


def add(path: str) -> bool:
    """Put `path` on the desk by hand — the explorer's "Open in project"
    button — at the TOP (index 0, D1386). True when it was added, False when
    it was already there (the row keeps its place: the sidebar focuses it
    rather than re-inserting). The one way onto the desk besides a task;
    `observe`'s dedupe on `known` means a later task under the folder adds
    nothing."""
    folder = canonical_fs_path(os.path.abspath(path)).rstrip("/")
    with _LOCK:
        state = read_state()
        if any(a["path"] == folder for a in state["apps"]):
            return False
        state["apps"].insert(0, {
            "path": folder,
            "addedAt": datetime.now(timezone.utc).isoformat(),
            # The button navigates to the app at once: it IS an open.
            "openedAt": _now_epoch(),
            "unread": False,
        })
        write_state(state)
        return True


def ensure(project: str) -> tuple[str | None, bool]:
    """The app folder `project` belongs to (`app_dir_for`), put on the desk if
    it is not there — the door-time check (module docstring). `(folder, added)`:
    folder None when the project is no app (or its registered folder is gone),
    `added` True only when this call put the row there, so a caller announces
    a change only when there was one. `add`'s stamp: the row is born opened,
    so a build that finished weeks ago does not light the dot the moment its
    task is looked at."""
    folder = app_dir_for(project)
    if folder is None or not os.path.isdir(folder):
        return None, False
    return folder, add(folder)


def open_entry(file: str, at: float) -> tuple[str | None, bool]:
    """A page was opened in a tab: when it is its folder's ENTRY page
    (`app_listing.app_entry` names it), the app was opened — put the folder
    on the desk if it is not there (`add`: born opened, at the top) and stamp
    it opened (`mark_opened`) — D1595: a quick link opens an app on its entry
    page, and an app opened that way joins the rail's Recent even when it
    never was on the desk. ``(folder, added)``; folder None — and nothing
    touched — for any other page (no marker, another page of the folder, a
    folder that is gone or on a mount the guard blocks).

    Cheap for plain browsing: a page that does not carry the marker itself
    (`has_fused_meta`, its first 4 KiB) is answered before the folder is
    listed. The folder is the entry's own (`app_entry` resolves it) and an
    existing row that names the same folder by another spelling (a symlink,
    a case-insensitive volume) is the one stamped, never a second row."""
    page = canonical_fs_path(os.path.abspath(file)).rstrip("/")
    parent = os.path.dirname(page)
    if not parent or parent == page or MountGuard().blocks_root(parent):
        return None, False
    if not os.path.isfile(page) or not app_listing.has_fused_meta(page):
        return None, False
    try:
        entry = app_listing.app_entry(parent)
    except OSError:
        return None, False
    if not entry or not _same_file(entry, page):
        return None, False
    folder = os.path.dirname(canonical_fs_path(entry)).rstrip("/")
    with _LOCK:  # re-entrant: lookup + insert are one step, so aliases never make two rows
        known = _desk_row_for(folder)
        if known is not None:
            mark_opened(known, at)
            return known, False
        added = add(folder)
        mark_opened(folder, at)
        return folder, added


def _same_file(a: str, b: str) -> bool:
    """Do `a` and `b` name one file — by inode when both stat, else by their
    canonical spelling (case folded where the platform folds it)."""
    try:
        return os.path.samefile(a, b)
    except OSError:
        return os.path.normcase(canonical_fs_path(a)) == os.path.normcase(canonical_fs_path(b))


def _desk_row_for(folder: str) -> str | None:
    """The desk row's stored path for `folder` under any spelling — the same
    directory by inode (a symlink, another case on a case-insensitive
    volume), else the same canonical spelling — or None. A row on a mount
    the guard blocks is matched by spelling only, never stat'ed."""
    guard = MountGuard()
    for a in read_state()["apps"]:
        if a["path"] == folder:
            return a["path"]
        if not guard.blocks(a["path"]) and _same_file(a["path"], folder):
            return a["path"]
    return None


def remove(path: str) -> bool:
    """Drop `path` from the desk. True when it was there. The archive
    side-effect is the ROUTER's (it owns the tasks) — this is only the table."""
    folder = canonical_fs_path(os.path.abspath(path)).rstrip("/")
    with _LOCK:
        state = read_state()
        kept = [a for a in state["apps"] if a["path"] != folder]
        if len(kept) == len(state["apps"]):
            return False
        state["apps"] = kept
        write_state(state)
        return True


def mark_opened(path: str, at: float) -> bool:
    """The user opened the app: stamp the row's ``openedAt`` with `at` (epoch,
    the server's clock) and clear its ``unread`` — the one gesture that clears
    the dot (see the unread section above). The next `observe` pass recomputes
    the flag against the new stamp, so only a task that finishes AFTER this
    lights it again. True when the row exists; False for a path not on the
    desk (nothing to clear on)."""
    folder = canonical_fs_path(os.path.abspath(path)).rstrip("/")
    with _LOCK:
        state = read_state()
        for a in state["apps"]:
            if a["path"] == folder:
                a["openedAt"] = float(at)
                a["unread"] = False
                write_state(state)
                return True
        return False


def _added_epoch(ts) -> float | None:
    if not isinstance(ts, str):
        return None
    try:
        return datetime.fromisoformat(ts).timestamp()
    except ValueError:
        return None


ICON_NAME = app_listing.ICON_NAME
ICON_NAMES = app_listing.ICON_NAMES


def app_icon(folder: str) -> dict | None:
    """The app's optional icon (``icon.svg``, else ``icon.png``) — ``{"icon":
    <canonical path>, "mtime": <epoch>}`` when one sits directly in the app
    folder, else None. The
    resolution itself lives in `app_listing.app_icon` (which the /apps listing
    reads through `app_dict`, so a card carries the same mark this row does);
    this wrapper only restates the path in the shell's canonical (forward-slash)
    form, which every other field of a desk row is already in."""
    found = app_listing.app_icon(folder)
    if found is None:
        return None
    return {"icon": canonical_fs_path(found["icon"]), "mtime": found["mtime"]}


def clone_folder_of(path: str) -> tuple[str, str, str] | None:
    """`(env, name, clone_dir)` when `path` IS a clone-shaped folder — one
    level under a known environment's `user/` — the folder itself, not a
    file in it, else None (see canvases.clone_dir_for). Says nothing about
    its marker: a reference copy left at `user/<name>` has this shape too."""
    from fused_render.canvases import clone_dir_for, clones_root

    clone = clone_dir_for(path)
    if clone is None:
        return None
    env, name, clone_dir = clone
    # The row must BE the clone (one level under the clones folder), not a
    # file in it. Plain and resolved spellings of that folder both name the
    # clone; nothing here resolves `path` (see clone_dir_for).
    real_root = os.path.realpath(clones_root(env))
    if path.rstrip("/") not in (
        canonical_fs_path(clone_dir).rstrip("/"),
        canonical_fs_path(os.path.join(real_root, name)).rstrip("/"),
    ):
        return None
    return env, name, clone_dir


def _canvas_of(path: str) -> dict | None:
    """`{env, name}` when the desk row IS a canvas clone (the clone dir
    itself, not a file in it), else None (`clone_folder_of`)."""
    found = clone_folder_of(path)
    if found is None:
        return None
    env, name, clone_dir = found
    # A reference copy `fused canvas mirror` left at `user/<name>` (D1476)
    # has the shape of a clone and is not one: it has no canvas page to open
    # until the user clones it. Only the marker says so. A folder that is
    # gone reads as no marker, so a deleted clone keeps its canvas row.
    from fused_render import canvas_marker

    if canvas_marker.is_reference(clone_dir):
        return None
    return {"env": env, "name": name}


def _recency(a: dict) -> float:
    """The clock a row is listed by: its newest task activity, else when it
    was added (a row with no tasks yet — the explorer's button put it here).
    Activity WINS when there is any, not the newer of the two: `observe`
    stamps ``addedAt`` with the discovery time, which is later than the task
    that got the row discovered (CodeRabbit on #1932). `_added_epoch` is None
    for an unparseable stamp; that row sorts last."""
    active = a.get("activeAt")
    active = float(active) if isinstance(active, (int, float)) else 0.0
    if active > 0.0:
        return active
    return _added_epoch(a.get("addedAt")) or 0.0


def list_apps() -> list[dict]:
    """The desk, newest activity first (the recency section above): a row's
    newest task ``happened_at``, else its ``added_at``; ties keep the stored
    (newest-added-first) order. Each: ``path`` (canonical), ``name``
    (folder name), ``kind`` (``linked`` for a registry folder, ``workspace``
    otherwise), ``entry`` (the page to run, or None), ``exists``, ``icon`` /
    ``icon_mtime`` (the optional ``icon.svg`` / ``icon.png``, see `app_icon`), ``added_at``
    (epoch), ``opened_at`` (epoch of the last `mark_opened`; 0 for a row a task
    put here that has never been opened), ``active_at`` (epoch of the newest
    task activity under it, 0 for none), ``unread`` (a task finished under it
    since that open — the sidebar's green dot, see the unread section). A
    folder that is gone or unreadable still lists — the row is the user's to
    remove — with ``exists`` false and no entry."""
    linked = {
        canonical_fs_path(os.path.abspath(e["path"])).rstrip("/")
        for e in registered_apps.read_entries()
    }
    guard = MountGuard()
    out = []
    # `sorted` is stable, so equal clocks keep the stored order.
    for a in sorted(read_state()["apps"], key=_recency, reverse=True):
        path = a["path"]
        entry = None
        exists = False
        icon = None
        if not guard.blocks(path):
            try:
                exists = os.path.isdir(path)
                if exists:
                    entry = app_listing.app_entry(path)
                    icon = app_icon(path)
            except OSError:
                exists = False
        out.append({
            "path": path,
            "name": os.path.basename(path.rstrip("/")) or path,
            "kind": "linked" if path in linked else "workspace",
            # Which canvas this row is (`{env, name}`), None for an app
            # folder: the sidebar splits the desk into Projects and Canvases
            # on it, and a canvas row opens the canvas's editor.
            "canvas": _canvas_of(path),
            "entry": canonical_fs_path(entry) if entry else None,
            "exists": exists,
            "icon": icon["icon"] if icon else None,
            "icon_mtime": icon["mtime"] if icon else None,
            "added_at": _added_epoch(a.get("addedAt")),
            "opened_at": (a["openedAt"] if isinstance(a.get("openedAt"), (int, float))
                          else None),
            "active_at": (float(a["activeAt"]) if isinstance(a.get("activeAt"), (int, float))
                          else 0.0),
            "unread": bool(a.get("unread")),
        })
    return out
