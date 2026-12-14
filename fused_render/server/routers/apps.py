"""The apps backends: list app folders and scaffold new ones.

``GET /api/apps`` is the exhaustive catalog used by the Apps hub. The Home
page's ``GET /api/apps/home`` is recent-first: it hydrates explicit paths from
the two recents stores and invokes that exhaustive workspace walk only when the
valid recents do not fill Home's single row.

Apps live ONE TO THREE levels under the workspace (``fused_dir()``,
~/Fused), found by a bounded recursive walk whose per-level rules are
written down in ``app_listing.workspace_apps``: A DECLARED PAGE IS WHAT MAKES A
FOLDER AN APP — its entry is the first non-hidden direct-child ``.html``
carrying ``<meta name="fused-app">``, the one signal at every depth (D301;
filenames, ``index.html`` included, declare nothing). A page-less folder is a
SHELF: it is never a card, but it IS walked, which is how the apps inside it
are found. A "tag" is the FIRST path segment — there is no registry or
whitelist, so a new tag is just a new folder, discovered on the next listing,
and a third-level app files under the same tag as its second-level neighbours.
The entry rule is shared (D269), so the card, the preview pane and the
templates all resolve one folder to one page.

The walk itself lives in ``fused_render/app_listing.py``, which also defines
what one listed app looks like. Each app reports its entry twice: ``entry`` is
the file a card opens and previews, ``entry_html`` the narrower claim that the
entry is a renderable page (the only one the HTML-only ``/render`` iframe may be
pointed at). For an app of this shape they are the same file. ``preview_image``
is a third, unrelated path: an authored ``preview.png`` at the folder's root,
which a card shows INSTEAD of rendering the entry live.

POST /api/apps/new scaffolds ``<workspace>/local/<name>/`` from the packaged
app starter kit (``fused_render/app_starter/`` — an ``index.html`` entry view
plus a ``CLAUDE.md``) and — when the request carries a prompt — creates ONE
TASK on the new folder's ``index.html`` carrying that prompt, due now
(``fused_render/schedule.py``). Creating an app is therefore the New task form
with three steps in front of it: name the app, make the folder, copy the
starter, then a task exactly like any the Tasks page makes. The scheduler's
own loop spawns the session (it wakes on the store write, so "now" is now),
its watcher records how the turn went, and the app's Tasks tab lists the row
with no new machinery — the same row a task scheduled by hand would get.
"local" is just this feature's own tag — nothing about the listing side treats
it specially.

Both paths also materialise the app's ``.fused/`` state folder — ``data/``,
``cache/`` and ``meta.json`` (``app_fused_dir``, D548, SPEC §47). Creation
hangs off ``record_app_open`` rather than off creation alone, because the
convention has to hold for every app authored before it existed, and a page
carrying the fused-app marker being rendered IS the app being opened (D301).

An app folder carries no ``.claude/`` of its own (D185); the starter
``CLAUDE.md`` references the canonical skills by name and fused-render supplies
them. The scaffolding session below gets them the way every session
fused-render spawns does — from the plugin root under the app's home dir,
loaded with ``--plugin-dir`` (skill_plugin.py, D216), refreshed at server
startup and again here at create time. The user's own later ``claude`` in the
folder is covered by the published plugin instead (user_plugin.py, D492), which
is machine-wide and synced only at startup.
"""
import asyncio
import logging
import os
import shutil
import threading
import time
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, Body, File, Form, Header, UploadFile
from fastapi.responses import JSONResponse

from fused_render import _platform, app_hidden, app_listing, fused_api_version, schedule
from fused_render.server.common import _error, _require_fused
from fused_render.shell import storage
from fused_render.shell.prefs import VALID_DEFAULT_MODELS
from fused_render.shell.seed import fused_dir

logger = logging.getLogger(__name__)

router = APIRouter()

# The packaged app starter kit: index.html + CLAUDE.md, both committed. No
# .claude/ ships in it (D185) — skills are supplied by fused-render instead
# (skill_plugin.py for the sessions it spawns, user_plugin.py for the rest).
_APP_STARTER_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(__file__))), "app_starter"
)


# ------------------------------------------------------------------- listing

# The walk and the entry contract live in `app_listing` rather than in this
# handler: they are the part worth testing directly (and reusing) — a route is
# not the right place for the rules about what an app IS. See that module.


def _workspace_apps() -> list[dict]:
    """The exhaustive workspace listing with its stored open timestamps."""
    root = fused_dir()
    apps = list(app_listing.workspace_apps(root))
    opened = _opened_at_by_app()
    for a in apps:
        a["opened_at"] = opened.get(_workspace_rel(root, a["path"]))
    return app_hidden.drop_hidden(apps)


# -- The paged listing's snapshot -----------------------------------------
#
# The hub is sorted by recency, so page 1 cannot be known without discovering
# EVERY app folder first: paging bounds how many cards are hydrated, never how
# many folders are walked. What takes the walk out of the request path is this
# snapshot: the discovery rows (`app_listing.light_app_dict`) for the workspace,
# merged with the linked folders and the exported `.fused` files, kept for
# SNAPSHOT_TTL_S. Page 2..N of one scroll, every chip click and every search
# keystroke read it and walk nothing.
#
# A time-to-live, not watcher invalidation (owner's call, 2026-10-05, design
# memo "Apps Hub Paging" Q1): the same posture as the git-repos query cache,
# no dependency on the index watcher running, and 20 s is
# the longest a folder dropped in from Finder goes unlisted. The create and
# showcase-sync refetches pass `fresh=1` and rebuild it outright, so the app
# the user just made is never behind the TTL.
#
# Measured on this machine (157 apps, 395 dirs listed): the walk is 14 ms
# warm and ~180 ms cold, the duckdb query behind the exported rows 379 ms
# cold (0.4 ms within its own TTL). Those are the costs one snapshot build
# pays, and what every request within the TTL does not.
SNAPSHOT_TTL_S = 20.0
_snapshot: tuple[str, float, list[dict]] | None = None
_snapshot_lock = threading.Lock()


def _discovery_rows(fresh: bool) -> list[dict]:
    """The merged discovery rows for the workspace, from the snapshot when it
    is fresh, rebuilt otherwise. Rows are shared between requests: callers
    read them and build their own lists, never mutate them in place."""
    global _snapshot
    from fused_render import registered_apps

    root = fused_dir()
    now = time.monotonic()
    # The lock covers the BUILD, not just the swap: a second request arriving
    # mid-build waits and then reads the finished snapshot rather than walking
    # again beside it. A `fresh` request that arrives mid-build rebuilds once
    # more after the first build lands — one extra walk on the create path,
    # which is the price of never answering a create with the pre-create rows.
    with _snapshot_lock:
        if (not fresh and _snapshot is not None and _snapshot[0] == root
                and now - _snapshot[1] < SNAPSHOT_TTL_S):
            return _snapshot[2]
        rows = app_listing.discover_workspace_apps(root)
        opened = _opened_at_by_app()
        for r in rows:
            r["opened_at"] = opened.get(_workspace_rel(root, r["path"]))
        rows.extend(registered_apps.registered_apps())
        # No `.fused` rows (AF-14): an app file is an installer, and the
        # installed copy under app/ is the app the hub lists. Uninstalled
        # showcase apps are hidden (app_hidden, AF-15).
        rows = app_hidden.drop_hidden(rows)
        _snapshot = (root, now, rows)
        return rows


def _reset_snapshot() -> None:
    """Test hook, and the create path's: drop the snapshot so the next paged
    request walks."""
    global _snapshot
    with _snapshot_lock:
        _snapshot = None


def _matches(row: dict, tag: str | None, category: str | None, q: str) -> bool:
    """The hub's filter, as the client used to apply it: a chip is an exact
    match on its facet, the query a case-insensitive substring of name, title,
    category or tag."""
    if tag is not None and row["tag"] != tag:
        return False
    if category is not None and row.get("category") != category:
        return False
    if q:
        hay = (row["name"], row.get("title") or "", row.get("category") or "", row["tag"])
        if not any(q in h.lower() for h in hay):
            return False
    return True


_stars_lock = threading.Lock()


def _stars_file() -> str:
    return os.path.join(storage.home_dir(), "starred_apps.json")


def _starred_apps() -> set[str]:
    paths = storage.read_json(_stars_file())
    return {p for p in paths if isinstance(p, str)} if isinstance(paths, list) else set()


@router.post("/api/apps/star")
def api_app_star(path: str = Body(...), starred: bool = Body(...),
                 x_fused: str | None = Header(default=None)):
    guard = _require_fused(x_fused)
    if guard:
        return guard
    # Store the catalog identity only. Never open or modify the target folder.
    with _stars_lock:
        paths = _starred_apps()
        if starred:
            paths.add(path)
        else:
            paths.discard(path)
        storage.write_json(_stars_file(), sorted(paths))
    return {"starred": starred}


AppSort = Literal["recent", "edited", "name", "oldest"]


def _paged_apps(offset: int, limit: int, tag: str | None, category: str | None,
                q: str, fresh: bool, sort: AppSort = "recent", starred: bool = False) -> dict:
    """Filter and sort the entire snapshot before slicing. Only hydrate the page."""
    rows = _discovery_rows(fresh)
    stars = _starred_apps()
    q = q.strip().lower()
    shown = [r for r in rows if (not starred or r["path"] in stars)
             and _matches(r, tag, category, q)]

    def order(row):
        if sort == "recent":
            return (-_app_recency(row), row["name"].casefold())
        name = (row.get("title") or row["name"]).casefold()
        if sort == "name":
            return (name, row["path"])
        edited = row.get("updated_at") or 0
        return (not edited, -edited if sort == "edited" else edited, name, row["path"])

    shown.sort(key=order)
    # Copy, then hydrate: the snapshot's rows are shared between requests and
    # `hydrate_app` fills its row in place.
    page = [app_listing.hydrate_app(dict(r)) for r in shown[offset:offset + limit]]
    for app in page:
        app["starred"] = app["path"] in stars
    _with_contrib(page)
    return {
        "apps": page,
        "offset": offset,
        "limit": limit,
        "total": len(shown),
        "total_all": len(rows),
        # Exported `.fused` rows contribute no Folders chip (app-categories.ts
        # repoChips): their tag names what the file IS, not where it came from.
        "tags": sorted({r["tag"] for r in rows if r.get("kind") != "appfile"}),
        "categories": sorted({r["category"] for r in rows if r.get("category")}),
    }


@router.get("/api/apps")
def api_apps(offset: int = 0, limit: int | None = None, tag: str | None = None,
             category: str | None = None, q: str = "", fresh: int = 0,
             sort: AppSort = "recent", starred: bool = False):
    """The hub's catalog. With `limit`, one PAGE of it (`_paged_apps`):
    `{apps, offset, limit, total, total_all, tags, categories}`, filtered and
    sorted server-side from the discovery snapshot. Without `limit`, the
    exhaustive listing in its original shape, `{apps}` — the launcher, the LAN
    share and the onboarding step read that and are unchanged by paging."""
    if limit is not None:
        return _paged_apps(
            max(0, offset), max(1, min(limit, 200)), tag, category, q, bool(fresh), sort, starred
        )
    from fused_render import registered_apps

    apps = _workspace_apps()
    # External folders the user opened through "Open app" — the registry's own
    # `openedAt` already rides in as `opened_at` (registered_apps.py), so these
    # sort by recency exactly as workspace apps do.
    apps.extend(registered_apps.registered_apps())
    apps = app_hidden.drop_hidden(apps)
    apps.sort(key=lambda a: (a["tag"].lower(), a["name"].lower()))
    return {"apps": _with_contrib(apps)}


def _with_contrib(rows: list[dict]) -> list[dict]:
    """Each row's optional `contrib: {label, inbox, kind}` card line
    (CONTRIB_LOOP §12.2), in place on rows this request owns — never the discovery
    snapshot's shared ones. One store read for the whole list and no git
    (contrib/refresh.decorate); rows are untouched while the sources phase
    is off — EXCEPT `contrib.block` (docs/CONTRIB_LOOP.md §18.4 B4: `{level,
    reason, what_to_do, confirmed, …}` of a Marketplace copy's block), which
    every row carries whatever the flags: enforcement is flag-independent
    (§18.8), so the card must be able to ask before a soft-blocked app opens."""
    from fused_render import marketplace
    from fused_render.contrib import refresh as contrib_refresh

    rows = contrib_refresh.decorate(rows)
    notices = marketplace.block_notices([r.get("path") for r in rows])
    for row in rows:
        b = notices.get(row.get("path"))
        if b:
            row["contrib"] = {**(row.get("contrib") or {}), "block": b}
    return rows


# Home renders one row, not the complete app catalog. Its common path follows
# the two stores that are already newest-first and hydrates only their explicit
# paths. The recursive workspace walk is a fallback for a cold/incomplete store:
# that is what discovers never-opened local apps and the ordinary `showcase/`
# workspace tag without charging every returning Home visit for discovery.
HOME_APPS_LIMIT = 12


def _workspace_path_for_recent(root: str, rel: str) -> str | None:
    """Resolve a recents key under ``root`` without allowing it to escape.

    The store is user-writable. Keep this pure string work: the caller performs
    the targeted filesystem probes only after the path has passed this gate.
    """
    parts = rel.replace(os.sep, "/").split("/")
    if (os.path.isabs(rel) or rel.startswith(".") or ".." in parts
            or not 1 <= len(parts) <= app_listing.MAX_APP_DEPTH):
        return None
    if any(not p or os.path.isabs(p) or os.path.splitdrive(p)[0] for p in parts):
        return None
    path = os.path.abspath(os.path.join(root, *parts))
    try:
        if os.path.commonpath((os.path.abspath(root), path)) != os.path.abspath(root):
            return None
    except ValueError:
        return None
    return path


def _recent_workspace_apps(limit: int) -> list[dict]:
    """Hydrate at most ``limit`` valid workspace recents in stored order."""
    from fused_render.index.ignore import MountGuard

    root = fused_dir()
    guard = MountGuard()
    if guard.blocks(root):
        return []
    apps: list[dict] = []
    for recent in _read_app_recents()["entries"]:
        opened_at = _opened_epoch(recent.get("openedAt"))
        if opened_at is None:
            continue
        path = _workspace_path_for_recent(root, recent["path"])
        if path is None or guard.blocks(path):
            continue
        try:
            if not os.path.isdir(path):
                continue
            entry_html = app_listing.app_entry(path)
        except OSError:
            continue
        if entry_html is None:
            continue
        parts = recent["path"].replace(os.sep, "/").split("/")
        app = app_listing.app_dict(
            path, os.path.basename(path), parts[0], entry_html,
            include_updated_at=False,
        )
        app["opened_at"] = opened_at
        apps.append(app)
        if len(apps) >= limit:
            break
    return apps


def _app_recency(app: dict) -> float:
    opened = app.get("opened_at")
    return opened if isinstance(opened, (int, float)) else (app.get("updated_at") or 0)


def recent_apps(limit: int) -> list[dict]:
    """At most ``limit`` recently OPENED apps, newest open first — the one
    definition of "recently opened" on this machine, merged from the three
    stores that record an open (every one written by GET /render, D301): the
    workspace recents (``app_recents.json``), the linked apps' own
    ``openedAt`` and the opened ``.fused`` files (D396). Every row carries
    ``opened_at``. Home's strip and the launcher's empty query both read
    this, so an app opened anywhere lands at the top of both."""
    from fused_render import registered_apps

    recent = _recent_workspace_apps(limit)
    recent.extend(
        registered_apps.registered_apps(
            limit=limit, include_updated_at=False, opened_only=True
        )
    )
    recent = app_hidden.drop_hidden(recent)
    recent.sort(
        key=lambda a: (-_app_recency(a), a["tag"].lower(), a["name"].lower())
    )
    return recent[:limit]


HomeSort = Literal["opened", "updated", "name"]


@router.get("/api/apps/home")
def api_home_apps(limit: int = HOME_APPS_LIMIT, sort: HomeSort = "opened"):
    """App cards for Home, ordered by ``sort``.

    ``opened`` (default): recent-first, with exhaustive discovery as fallback.
    A warm Home visit touches only explicit paths from the recents stores
    (`recent_apps`). When those do not fill its single row, the ordinary
    workspace listing runs once and fills the holes; because showcase is an
    ordinary workspace tag, that fallback preserves unopened showcase cards
    as well as new local apps.

    ``updated``: the hub's catalog (the discovery snapshot), most recently
    edited first.

    ``name``: the hub's catalog, case-folded by name, then tag.
    """
    limit = max(1, min(limit, HOME_APPS_LIMIT))
    if sort != "opened":
        rows = list(_discovery_rows(fresh=False))
        if sort == "updated":
            rows.sort(key=lambda a: (-(a.get("updated_at") or 0), a["name"].casefold()))
        else:
            rows.sort(key=lambda a: (a["name"].casefold(), a["tag"].casefold()))
        # Hydrate only the slice, on copies: the snapshot's rows are shared.
        return {"apps": _with_contrib([app_listing.hydrate_app(dict(r)) for r in rows[:limit]])}
    recent = recent_apps(limit)
    if len(recent) >= limit:
        return {"apps": _with_contrib(recent)}

    seen = {os.path.normcase(os.path.abspath(a["path"])) for a in recent}
    discovered = sorted(
        _workspace_apps(),
        key=lambda a: (-_app_recency(a), a["tag"].lower(), a["name"].lower()),
    )
    for app in discovered:
        identity = os.path.normcase(os.path.abspath(app["path"]))
        if identity in seen:
            continue
        recent.append(app)
        seen.add(identity)
        if len(recent) >= limit:
            break
    return {"apps": _with_contrib(recent)}


def _workspace_rel(root: str, path: str) -> str | None:
    """`path` as a workspace-relative, forward-slash key, or None when it isn't
    inside the workspace. The store's identity: unique at every depth the walk
    lists (1-3), where (tag, name) is not — two depth-3 apps under different
    shelves of one tag share both. Normalized to "/" so a key written on
    Windows matches the split in _app_folder_exists; the replace is os.sep-
    conditional because on POSIX a backslash is a legal filename character."""
    rel = _platform.relpath_within(os.path.abspath(path), os.path.abspath(root))
    if rel == "." or rel.startswith(".."):
        return None
    return rel.replace(os.sep, "/") if os.sep != "/" else rel


def _opened_at_by_app() -> dict[str, float]:
    """Workspace-relative app path → last-open time as epoch seconds
    (updated_at's unit), from the recents store. The file is user-writable, so
    a malformed openedAt just drops that entry — a bad timestamp must never
    fail the listing."""
    out: dict[str, float] = {}
    for e in _read_app_recents()["entries"]:
        ts = e.get("openedAt")
        if not isinstance(ts, str):
            continue
        try:
            out[e["path"]] = datetime.fromisoformat(ts).timestamp()
        except ValueError:
            continue
    return out


def _opened_epoch(value) -> float | None:
    """An ISO open timestamp as epoch seconds, or None when user-corrupt."""
    if not isinstance(value, str):
        return None
    try:
        return datetime.fromisoformat(value).timestamp()
    except ValueError:
        return None


# ------------------------------------------------------------------- recents
#
# App-builder recents at ~/.fused-render/app_recents.json — its OWN store,
# fully independent of the explorer's recents.json (shell/recents.py). Entries
# identify an app by its WORKSPACE-RELATIVE path (`path`, e.g. "local/demo" or
# "tag/shelf/app") — unique at every depth the walk lists, where the previous
# (tag, name) key was not — newest-first, deduped, capped. GET filters entries
# whose app folder is gone (read-only — the folder may come back). The
# workspace is always local, so plain isdir checks are safe here.

# The store is the sort input for /home and /apps (opened_at in GET /api/apps),
# not just a short recents row — so the cap must comfortably exceed the number
# of apps a user actively cycles through, or open #N+1 silently loses its rank.
APP_RECENTS_CAP = 200


def _app_recents_path() -> str:
    from fused_render.shell import storage

    return os.path.join(storage.home_dir(), "app_recents.json")


def _read_app_recents() -> dict:
    from fused_render.shell import storage

    data = storage.read_json(_app_recents_path())
    if not isinstance(data, dict):
        return {"entries": []}
    entries = data.get("entries")
    return {
        "entries": [
            e
            for e in (entries if isinstance(entries, list) else [])
            if isinstance(e, dict) and isinstance(e.get("path"), str)
        ]
    }


def _app_folder_exists(rel: str) -> bool:
    """Does the workspace-relative app path currently resolve to a folder on
    disk? Rejects a key that would escape the workspace — the store is
    user-writable, so `rel` cannot be trusted to stay under it."""
    # Split on the OS separator too: a user-edited backslash key on Windows
    # must not smuggle `..` past a "/"-only split. Segments are then vetted
    # individually — a drive-relative segment like "C:foo" would make a
    # starred os.path.join discard the workspace base entirely, so anything
    # carrying a drive or absolute form is rejected, and the join happens as
    # ONE "/"-joined string (a legal separator on Windows as well) so no
    # segment can ever reset the base.
    parts = rel.replace(os.sep, "/").split("/")
    if os.path.isabs(rel) or rel.startswith(".") or ".." in parts:
        return False
    if any(not p or os.path.isabs(p) or os.path.splitdrive(p)[0] for p in parts):
        return False
    return os.path.isdir(os.path.join(fused_dir(), "/".join(parts)))


@router.get("/api/apps/icon")
def api_app_icon(path: str):
    """The optional icon (``icon.svg``, else ``icon.png``) of the app that
    owns ``path`` — the folder
    itself, or a file anywhere inside an app (a page open in the explorer).
    Ownership is the tasks' rule (`current_apps.app_dir_for`: registry first,
    then the workspace climb to the first tagged folder), so the favicon on
    `/explorer/.../index.html` agrees with the Projects row. `{"icon": null}`
    for anything outside an app or an app without the file; `mtime` rides
    along for cache-busting."""
    from fused_render import current_apps

    if not isinstance(path, str) or not os.path.isabs(path):
        return {"icon": None}
    folder = current_apps.app_dir_for(path)
    if folder is None:
        return {"icon": None}
    try:
        found = current_apps.app_icon(folder)
    except OSError:
        found = None
    return found or {"icon": None}


# A generated emoji glyph is a few hundred bytes; a hand-drawn one a few KB.
# 64 KiB is headroom, not a target.
_ICON_MAX_BYTES = 64 * 1024


@router.post("/api/apps/icon")
def api_app_set_icon(
    path: str = Body(default="", embed=True),
    svg: str = Body(default="", embed=True),
    x_fused: str | None = Header(default=None),
):
    """Write (or replace) the app's ``icon.svg`` — the Projects row glyph and
    the tab favicon (`current_apps.app_icon`). The sidebar's icon picker posts
    here: the row hands over its folder path and the emoji the user picked,
    wrapped client-side in a small standalone svg. Ownership is the same rule
    the GET applies (`current_apps.app_dir_for`), so anything the row can show
    an icon for can take one, linked apps included. The svg lands via a
    sibling temp file and ``os.replace`` — the preview.png posture — so an
    interrupted write never leaves a truncated file the favicon would serve.
    """
    from fused_render import current_apps

    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    if not path or not os.path.isabs(path):
        return _error("path must be an absolute app folder path")
    folder = current_apps.app_dir_for(path)
    if folder is None:
        return _error("not an app folder", status=404)
    body = svg.strip() if isinstance(svg, str) else ""
    if not (body.startswith("<svg") or body.startswith("<?xml")):
        return _error("icon must be an svg document")
    if len(body.encode("utf-8")) > _ICON_MAX_BYTES:
        return _error("icon is larger than 64 KiB")
    target = os.path.join(folder, current_apps.ICON_NAME)
    replaced = os.path.isfile(target)
    tmp = os.path.join(folder, f".{current_apps.ICON_NAME}.{os.getpid()}.tmp")
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(body)
        os.replace(tmp, target)
    except OSError as exc:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return _error(f"could not write icon.svg: {exc.strerror or exc}", status=500)
    return {"path": target, "replaced": replaced}


@router.delete("/api/apps/icon")
def api_app_remove_icon(
    path: str,
    x_fused: str | None = Header(default=None),
):
    """Delete the app's icon — EVERY name in ``ICON_NAMES`` (``icon.svg`` and
    ``icon.png``), so the picker's "Remove" means "no icon": unlinking only
    the svg would resurface a png the author dropped in underneath, not the
    generic mark the button promises. A folder with none is already there:
    ``removed`` false, not an error."""
    from fused_render import current_apps

    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    if not path or not os.path.isabs(path):
        return _error("path must be an absolute app folder path")
    folder = current_apps.app_dir_for(path)
    if folder is None:
        return _error("not an app folder", status=404)
    removed = False
    for name in current_apps.ICON_NAMES:
        target = os.path.join(folder, name)
        try:
            os.unlink(target)
            removed = True
        except FileNotFoundError:
            continue
        except OSError as exc:
            return _error(f"could not remove {name}: {exc.strerror or exc}", status=500)
    return {"removed": removed}


@router.get("/api/apps/entry")
def api_app_entry(path: str, opened: bool = False):
    """The folder's app entry (its first tagged top-level page — the one rule,
    `app_listing.app_entry`) or null. The explorer's "Open app" button asks
    THIS instead of re-deriving the rule from filenames client-side: under the
    marker rule (D301) a name tells the client nothing, and a second copy of
    the rule in the shell is a copy that drifts. Any folder may be asked,
    workspace or not; an unreadable or entry-less one is `entry: null`.

    `opened=1` says "the explorer just opened this folder": a folder that
    resolves an entry is an app being opened, so the git auto-sync check is
    noted for it (throttled, off-thread, best-effort) — the listing never
    renders the entry page, so /render's own trigger never fires for a folder
    visit. Recency is NOT recorded (that stays render-only). The probes that
    also ask this endpoint (menus, thumbnails, the app page) omit it."""
    from fused_render.index.ignore import MountGuard

    entry = None
    if isinstance(path, str) and os.path.isabs(path) and not MountGuard().blocks(path):
        try:
            if os.path.isdir(path):
                entry = app_listing.app_entry(path)
        except OSError:
            entry = None
    if opened and entry:
        try:
            from fused_render import git_upstream

            git_upstream.note_app_opened(os.path.dirname(entry))
        except Exception:  # noqa: BLE001 — housekeeping must not fail the probe
            logger.warning("git auto-sync note failed for %s", path, exc_info=True)
        try:
            from fused_render.contrib import refresh as contrib_refresh

            contrib_refresh.note_app_opened(os.path.dirname(entry))
        except Exception:  # noqa: BLE001 — housekeeping must not fail the probe
            logger.warning("contrib open note failed for %s", path, exc_info=True)
    out = {
        "entry": entry,
        # The fused page API version the entry declares (`<meta
        # name="fused-api-version">`, 0 when undeclared — every app authored
        # before the tag existed) beside the version the runtime speaks now.
        # `api_version < current_api_version` is "behind", which is now one ROW
        # of the App Doctor checklist (`app_doctor.report`) rather than a button
        # of its own. Null when there is no entry to read it off.
        "api_version": fused_api_version.api_version(entry) if entry else None,
        "current_api_version": fused_api_version.current_version(),
        # A migration task on this entry that has not finished — the button
        # reads "in progress" instead of offering a second one. Null when none.
        "migration_task": _live_migration_task(entry) if entry else None,
    }
    if entry:
        # The open gate (docs/CONTRIB_LOOP.md §18.4 B4): a copy whose running
        # version Fused hard-blocked does not open — every caller, not only
        # `opened=1`, since the app page probes without it. 423 with the
        # notice payload (`{"blocked": {...}}`, contrib.blocks.gate's) the
        # shell's BlockedNotice draws. Asked AFTER the open notes above: the
        # enforcement they kick may already have rolled the copy back.
        from fused_render import marketplace

        app_dir = os.path.dirname(entry)
        blocked = marketplace.open_gate(app_dir)
        if blocked:
            return JSONResponse(blocked, status_code=423)
        # A soft block (or a hard one already rolled back) rides the answer
        # whatever the Community flags say — the app page asks before it
        # opens off this, since it reads /api/contrib/app only with the flags
        # on (§18.8: enforcement is flag-independent). Same shape as the
        # /api/apps rows' `contrib.block`.
        block = marketplace.block_notice(app_dir)
        if block:
            out["contrib"] = {"block": block}
    return out


def _live_app_task(entry_html: str, is_ours) -> dict | None:
    """The stored task on `entry_html` that is still LIVE — pending, sending,
    or sent with no `turn` verdict yet — and whose prompt `is_ours` claims, as
    `{id, state, run_id}`, or None.

    A task family is recognised by its prompt's fixed first words rather than
    by a field of its own on the schedule entry: the entries are the New task
    form's own shape, and a feature-specific column on them would be a second
    schema for every consumer to know about. "Finished" is the schedule's own
    verdict (`turn` is stamped ok/failed/cancelled when the run closes), so a
    session that died halfway frees the button again rather than pinning it
    forever — what LANDED is always read off the folder itself, never off the
    task."""
    want = os.path.realpath(entry_html)
    try:
        entries = schedule.list_entries()
    except Exception:  # noqa: BLE001 — a store that cannot be read is "none live"
        return None
    for e in entries:
        if e.get("state") not in (schedule.PENDING, schedule.SENDING, schedule.SENT):
            continue
        if e.get("turn"):
            continue
        if not is_ours(e.get("message")):
            continue
        target = str(e.get("target") or "")
        if not target or os.path.realpath(target) != want:
            continue
        return {
            "id": str(e.get("id") or ""),
            "state": str(e.get("state") or ""),
            "run_id": e.get("run_id") or None,
        }
    return None


def _live_migration_task(entry_html: str) -> dict | None:
    """The live fused-API migration task on `entry_html`, or None. The tag on
    disk stays the one truth about whether the migration LANDED — this only
    says whether one is underway."""
    return _live_app_task(entry_html, fused_api_version.is_migration_prompt)


@router.post("/api/apps/migrate")
def api_migrate_app(body: dict = Body(...), x_fused: str | None = Header(default=None)):
    """Create the MIGRATION task: move the app's entry page (and the rest of
    the folder that speaks `fused`) from the fused API version it declares to
    the current one. The prompt is one line that names the jump and invokes
    the `fused-render-api-migration` skill — the skill owns the per-version
    notes (v2 → v5 reads v3 + v4 + v5) and the procedure
    (`fused_api_version.migration_prompt`). The task lands on the entry page,
    the same shape and the same seam as the scaffolding task `/api/apps/new`
    creates, so the app's Tasks tab lists it and the Claude pane can attach to
    its run. The version tag itself is the session's to write: stamping it
    here would declare a migration done before the code moved.

    NO UI CALLS THIS ANY MORE. The Migrate button on the app page and on the
    explorer's entry-page topbar became the App Doctor button, and a stale
    version tag is one ROW of that checklist (`app_doctor.report`) — its fix
    session routes that row through this same migration skill itself. This
    endpoint stays as the narrow way to ask for exactly that one task."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard

    path = body.get("path")
    if not isinstance(path, str) or not os.path.isabs(path):
        return _error("'path' must be an absolute folder path")
    model = body.get("model", "")
    effort = body.get("effort", "")
    for field, value, allowed in (("model", model, VALID_DEFAULT_MODELS),
                                  ("effort", effort, _VALID_SESSION_EFFORTS)):
        err = _session_choice_error(field, value, allowed)
        if err is not None:
            return _error(err)

    from fused_render.index.ignore import MountGuard

    if MountGuard().blocks(path) or not os.path.isdir(path):
        return _error("no such app folder", status=404)
    try:
        entry_html = app_listing.app_entry(path)
    except OSError:
        entry_html = None
    if not entry_html:
        return _error('this folder has no app entry page (no <meta name="fused-app">)',
                      status=404)

    from_version = fused_api_version.api_version(entry_html)
    to_version = fused_api_version.current_version()
    if from_version >= to_version:
        return _error(
            f"already on fused API version {from_version} (current is {to_version})",
            status=409)
    if _live_migration_task(entry_html) is not None:
        return _error("a migration task for this app is already in progress",
                      status=409)

    prompt = fused_api_version.migration_prompt(entry_html, from_version, to_version)
    task, task_error = _create_app_task(entry_html, prompt, model, effort)
    return {
        "path": os.path.abspath(path),
        "entry_html": entry_html,
        "from_version": from_version,
        "to_version": to_version,
        # Same keys as /api/apps/new, same meaning: the stored entry with
        # its `run_id` once the send resolved, and why no entry was stored.
        "task": task,
        **_task_error_keys(task_error),
    }


def _doctor_folder(path) -> tuple[str, JSONResponse | None]:
    """`(folder, error)` for a doctor request's `path` — the shared preflight
    both verbs run. A folder is enough: unlike migrate, the report says for
    itself whether there is an entry page (it is the first row of the
    checklist), so a folder with none is a REPORT, not a 404."""
    from fused_render.index.ignore import MountGuard

    if not isinstance(path, str) or not os.path.isabs(path):
        return "", _error("'path' must be an absolute folder path")
    if MountGuard().blocks(path) or not os.path.isdir(path):
        return "", _error("no such app folder", status=404)
    return os.path.abspath(path), None


def _live_doctor_tasks(entry_html: str | None) -> dict[str, dict]:
    """`{check_id: task}` for every App Doctor fix task on `entry_html` that
    is still live — the per-check version of `_live_app_task`, since the fix
    task is one per ROW (the row's Fix/Review button, or "Fix all" under
    `app_doctor.ALL`) rather than one for the whole report. Reuses the same
    schedule scan `_live_app_task` does rather than calling it once per row:
    a report has a dozen rows, and a dozen passes over the same entries
    table would be a dozen times the cost for the same answer."""
    from fused_render import app_doctor

    if not entry_html:
        return {}
    want = os.path.realpath(entry_html)
    try:
        entries = schedule.list_entries()
    except Exception:  # noqa: BLE001 — a store that cannot be read is "none live"
        return {}
    live: dict[str, dict] = {}
    for e in entries:
        if e.get("state") not in (schedule.PENDING, schedule.SENDING, schedule.SENT):
            continue
        if e.get("turn"):
            continue
        message = str(e.get("message") or "")
        if not app_doctor.is_doctor_prompt(message):
            continue
        target = str(e.get("target") or "")
        if not target or os.path.realpath(target) != want:
            continue
        check_id = app_doctor.doctor_task_check_id(message)
        if not check_id:
            continue
        live[check_id] = {
            "id": str(e.get("id") or ""),
            "state": str(e.get("state") or ""),
            "run_id": e.get("run_id") or None,
        }
    return live


@router.get("/api/apps/doctor")
def api_app_doctor(path: str, fetch: bool = True):
    """The App Doctor report for one folder: the deterministic checklist the
    modal draws (`app_doctor.report` — what it checks and why lives there),
    each row carrying its own live fix task if one is already running.

    No `check`-scoped variant here — an earlier build had one (re-run just
    one row, cheaper than the whole walk), meant for "a row refreshing
    itself after its own fix task lands". That moment never actually occurs:
    creating a fix task navigates away and closes the dialog, so the only
    refresh path is closing and reopening it, which already re-runs the
    whole report. `frontend/src/platform/lib/api.ts`'s `getAppDoctorCheck`
    had no caller anywhere in `frontend/src`, so both it and this branch were
    removed together rather than shipping untested surface. `app_doctor.
    report_one` itself stays — the per-check POST fix task below still uses
    it to gather one row's findings without paying for the rest.

    Read-only and cheap enough for a button press: a bounded walk of the
    folder plus one `git status`/`git rev-list`. Nothing here forms a
    judgment about a finding — that is the fix task's job, and the fix task
    is a Claude session running the skill (POST, below).

    A row's own `task` reflects EITHER a fix session on that one row OR a
    live "Fix all" session (`app_doctor.ALL`) — the server allows only one
    fix session per app at a time, so while "Fix all" is running every
    failing row is just as much "already being worked on" as a row with its
    own task, and the modal's per-row Fix/Review button and its footer must
    both read that as in-progress rather than idle (see `_live_doctor_tasks`:
    `"all"` is never a real check id, so a naive `live.get(c["id"])` would
    silently drop a live Fix-all session for every row).

    OPENING DOCTOR FORCES A FETCH: unlike every other caller of the `git` row
    (which only ever reads `git_upstream`'s own throttled background cache),
    this GET is the modal's own "load" — the one moment a person is actually
    looking at "Repo in sync" and deciding whether to trust it. So this calls
    `git_upstream.force_check` first, bypassing the normal five-minute
    throttle, bounded to `DOCTOR_TIMEOUT_S` so a slow or unreachable remote
    never makes the modal hang: past that budget it just proceeds with
    whatever's cached (fresh or stale) while the fetch keeps running in the
    background, and `app_doctor.report`'s own `_repo_health_check` reads
    whatever `force_check` managed to land."""
    from fused_render import app_doctor, git_upstream

    folder, err = _doctor_folder(path)
    if err is not None:
        return err

    try:
        entry_html = app_listing.app_entry(folder)
    except OSError:
        entry_html = None
    fixes = _live_doctor_tasks(entry_html)
    all_task = fixes.get(app_doctor.ALL)

    # `fetch=0` is the PASSIVE read: the header status dot asks on every app
    # open, and that must not turn into a forced git fetch each time (nor
    # block on the remote). The row then reads `git_upstream`'s own
    # throttled cache, as every other caller does.
    if fetch:
        git_upstream.force_check(folder)
    report = app_doctor.report(folder)
    for c in report["checks"]:
        c["task"] = fixes.get(c["id"]) or all_task
    return report


@router.post("/api/apps/doctor")
def api_app_doctor_fix(body: dict = Body(...),
                       x_fused: str | None = Header(default=None)):
    """Create the FIX task for ONE row: a session that triages (for a
    candidate row) and fixes what is safe to fix in that row alone. The
    prompt is one line invoking the `fused-render-app-doctor` skill, pointed
    at that check's own section (`app_doctor.doctor_prompt`) — the skill owns
    the judgment about which hits are real and where each kind of fix
    belongs. `check: "all"` is "Fix all": one session over every currently
    FAILING row, section order, each with its own findings inline
    (`app_doctor.doctor_prompt_all`) — the footer's one button, the per-row
    Fix/Review buttons' bulk sibling.

    `check` in the body selects the row (or `"all"`): 400 for anything else.
    Still ONE LIVE TASK PER APP, not per row: two sessions rewriting the same
    folder at once — even over different rows, even "Fix all" alongside a
    single row — is a merge nobody asked for, so the 409 gate is the same
    whole-app scan `_live_app_task` always ran, just reused here rather than
    duplicated. Same shape and same seam as the scaffolding task
    `/api/apps/new` creates, so the app's Tasks tab lists it and the Claude
    pane can attach to its run."""
    from fused_render import app_doctor

    guard = _require_fused(x_fused)
    if guard is not None:
        return guard

    folder, err = _doctor_folder(body.get("path"))
    if err is not None:
        return err
    check_id = body.get("check")
    valid_checks = (app_doctor.ALL,) + app_doctor.CHECK_ORDER
    if not isinstance(check_id, str) or check_id not in valid_checks:
        return _error(f"'check' must be one of: {', '.join(valid_checks)}")
    model = body.get("model", "")
    effort = body.get("effort", "")
    for field, value, allowed in (("model", model, VALID_DEFAULT_MODELS),
                                  ("effort", effort, _VALID_SESSION_EFFORTS)):
        cerr = _session_choice_error(field, value, allowed)
        if cerr is not None:
            return _error(cerr)

    try:
        entry_html = app_listing.app_entry(folder)
    except OSError:
        entry_html = None
    if not entry_html:
        # A task has to land ON a page (that is what lets "open this task"
        # reach the app rather than the folder), so the one finding the doctor
        # cannot hand to a session is the missing entry itself.
        return _error('this folder has no app entry page (no <meta name="fused-app">)',
                      status=404)
    if _live_app_task(entry_html, app_doctor.is_doctor_prompt) is not None:
        return _error("an App Doctor task for this app is already in progress",
                      status=409)

    if check_id == app_doctor.ALL:
        prompt = app_doctor.doctor_prompt_all(
            entry_html, app_doctor.report(folder)["checks"])
    else:
        row = app_doctor.report_one(folder, check_id)
        findings = row["findings"] if row else []
        detail = row["detail"] if row else ""
        prompt = app_doctor.doctor_prompt(entry_html, check_id, findings, detail)
    task, task_error = _create_app_task(entry_html, prompt, model, effort,
                                        strict_mcp=True)
    return {
        "path": folder,
        "entry_html": entry_html,
        "check": check_id,
        # Same keys as /api/apps/new, same meaning: the stored entry with
        # its `run_id` once the send resolved, and why no entry was stored.
        "task": task,
        **_task_error_keys(task_error),
    }


# The authored thumbnail's cap and signature — the same two the .fused
# export applies to a capture (appfile.py), because it is the same picture:
# a card still, ~1280x800, and canvas.toBlob("image/png") is the only thing
# that produces it.
_PREVIEW_MAX_BYTES = 8 * 1024 * 1024
_PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


@router.post("/api/apps/preview")
async def api_app_set_preview(
    path: str = Form(default=""),
    preview: UploadFile | None = File(default=None),
    x_fused: str | None = Header(default=None),
):
    """Write (or replace) the app folder's authored still, ``preview.png``.

    The explorer's path-bar menu offers "Set Current View as Preview" on an
    app's entry page (Akshil, 2026-08-27): the page captures the pixels the
    preview frame is showing (appShot.captureAppPreview — the same tab capture
    the .fused export bakes in) and posts them here. The file lands under the
    ONE name `app_listing.app_preview_image` reads, so a card shows it on its
    next listing with no new plumbing.

    Only an APP folder takes one — `app_listing.app_entry(path)` must resolve —
    because a preview.png in a folder that is not an app is a stray file
    nothing will ever read. Written to a sibling temp file and `os.replace`d so
    an interrupted write never leaves the zero-length file `app_preview_image`
    would (rightly) treat as absent while a real one sat there a moment ago.
    ``replaced`` tells the caller which of the two verbs it just did.
    """
    from fused_render.index.ignore import MountGuard

    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    if not path or not os.path.isabs(path):
        return _error("path must be an absolute app folder path")

    def _check_folder() -> JSONResponse | None:
        # Stat + reading the app's pages: blocking, so off the event loop.
        if MountGuard().blocks(path) or not os.path.isdir(path):
            return _error("not a folder", status=404)
        if app_listing.app_entry(path) is None:
            return _error("not an app folder: no page carries the fused-app marker")
        return None

    def _write(raw: bytes) -> dict | JSONResponse:
        target = os.path.join(path, app_listing.PREVIEW_IMAGE_NAME)
        replaced = os.path.isfile(target)
        tmp = os.path.join(
            path, f".{app_listing.PREVIEW_IMAGE_NAME}.{os.getpid()}.tmp"
        )
        try:
            with open(tmp, "wb") as fh:
                fh.write(raw)
            os.replace(tmp, target)
        except OSError as exc:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            return _error(
                f"could not write preview.png: {exc.strerror or exc}", status=500
            )
        return {"path": target, "replaced": replaced}

    refused = await asyncio.to_thread(_check_folder)
    if refused is not None:
        return refused
    if preview is None:
        return _error("preview.png is required")
    raw = await preview.read(_PREVIEW_MAX_BYTES + 1)
    if not raw or not raw.startswith(_PNG_MAGIC):
        return _error("preview must be a PNG")
    if len(raw) > _PREVIEW_MAX_BYTES:
        return _error("preview is larger than 8 MiB")
    return await asyncio.to_thread(_write, raw)


@router.get("/api/apps/recents")
def api_app_recents():
    entries = [
        e for e in _read_app_recents()["entries"] if _app_folder_exists(e["path"])
    ]
    return {"entries": entries}


def _apply_owned_experts(path: str) -> None:
    """The open is the catch-all door for an app's own experts
    (experts/owned.py): an app that arrived by a terminal `git pull`, a hand
    copy, a starter or a bundle gets the experts it carries here. One
    directory listing when it carries none (`appfile.apply_experts_later`);
    the apply itself runs off the request and compares one hash when nothing
    changed. Ahead of the workspace/registered fork, like `.fused/`: a linked
    folder is an app too.

    Never in a Try copy (contrib/trycopy.py): a scratch clone of an app the
    user already has, thrown away on accept or decline, must not install or
    update anything outside itself. Its own copy (same app id) is the one
    that provides the expert."""
    try:
        from fused_render import appfile
        from fused_render.contrib import trycopy

        if _is_inside(path, trycopy.try_root()):
            return
        appfile.apply_experts_later(path)
    except Exception:  # noqa: BLE001 — an expert never fails the open
        logger.warning("owned experts: apply on open failed for %s", path, exc_info=True)


def _is_inside(path: str, root: str) -> bool:
    try:
        p = os.path.normcase(os.path.realpath(path))
        r = os.path.normcase(os.path.realpath(root))
    except OSError:
        return False
    return p == r or p.startswith(r.rstrip(os.sep) + os.sep)


def record_app_open(path: str, title: str | None = None) -> bool:
    """Record that the app folder at absolute `path` was just opened.

    THE CALLER IS GET /render (D301): a page carrying the fused-app marker
    being rendered IS the open — every surface that shows an app renders it,
    so recording here needs no cooperation from any button or client post
    (the shell's "Open app" flow, D297, no longer records anything). Inside
    the workspace the open lands in the recents store (keyed workspace-
    relative); outside, opening IS registering — `registered_apps.record_open`
    puts the folder on the /apps hub and stores the open time itself.

    Opening an app is also where its ``.fused/`` folder comes into being
    (``app_fused_dir.ensure``, D548): the convention has to hold for the apps
    that existed before it, and the render path is the one moment the server
    knows a folder is being used AS an app. Deliberately ahead of the
    workspace/registered fork — a linked folder outside ~/Fused is just as much
    an app — and deliberately not part of this function's return value, which
    answers "was the open recorded?" and nothing else.

    Gated on ``app_listing.app_entry`` rather than on reaching this function,
    so the folder is created for APPS and nothing else. GET /render has already
    established the marker by the time it calls here, so the gate never changes
    that path's answer; what it rules out is the legacy POST endpoint below,
    whose ``path`` is an arbitrary caller-supplied directory that no branch
    validates before the fork.
    """
    from fused_render import app_fused_dir, app_listing
    from fused_render.shell import storage

    try:
        if app_listing.app_entry(path) is not None:
            app_fused_dir.ensure(path)
            _apply_owned_experts(path)
    except OSError:
        pass  # unreadable dir — the recency question below answers itself

    rel = _workspace_rel(fused_dir(), path)
    if rel is None:
        # Validation (exists, has a declared entry, not behind a wedged mount)
        # is the module's.
        from fused_render import registered_apps

        return registered_apps.record_open(path)
    if not _app_folder_exists(rel):
        return False
    data = _read_app_recents()
    # Dedupe by path; a title-less re-record keeps the last known title.
    existing_title = None
    kept = []
    for e in data["entries"]:
        if e["path"] == rel:
            t = e.get("title")
            if existing_title is None and isinstance(t, str) and t:
                existing_title = t
            continue
        kept.append(e)
    entry = {
        "path": rel,
        "openedAt": datetime.now(timezone.utc).isoformat(),
    }
    if title is not None:
        entry["title"] = title
    elif existing_title is not None:
        entry["title"] = existing_title
    data["entries"] = [entry, *kept][:APP_RECENTS_CAP]
    storage.write_json(_app_recents_path(), data)
    return True


@router.post("/api/apps/recents/open")
def api_app_recent_open(
    body: dict = Body(...), x_fused: str | None = Header(default=None)
):
    # Kept for older clients: the shell no longer posts here (D301 — the open
    # is recorded by GET /render when it serves a marker-carrying page).
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    path = body.get("path")
    if not isinstance(path, str) or not path:
        return _error("path required", 400)
    title_raw = body.get("title")
    title = title_raw.strip() if isinstance(title_raw, str) and title_raw.strip() else None
    return {"recorded": record_app_open(path, title)}


# ------------------------------------------------------------------ creation

def _app_name_error(name) -> str | None:
    """Why `name` is not usable as an app folder name, or None if it is.
    Mirrors the frontend's appNameError (Home.tsx) so the modal's inline check
    and the server agree; the server stays authoritative."""
    if not isinstance(name, str) or not name.strip():
        return "'name' must be a non-empty string"
    # The caller creates the folder from name.strip(), so the trimmed value is
    # what reaches the filesystem — " .hidden" must be rejected like ".hidden".
    trimmed = name.strip()
    if "/" in trimmed or "\\" in trimmed:
        return "invalid app name: no '/' or '\\'"
    if trimmed.startswith("."):
        return "invalid app name: no leading '.'"
    return None


# What the hero composer's two pickers may ask for. Models are
# VALID_DEFAULT_MODELS — the claude template's MODELS vocabulary,
# already written down once in shell/prefs.py — so a third copy of that list
# cannot drift from the control it feeds. Efforts have no such home yet: the
# template's EFFORTS list is JS, and this is the first Python caller that needs
# it, so the tuple lives here until a second one does.
#
# `""` is a first-class member of both, exactly as it is in
# VALID_DEFAULT_MODELS: "no flag", so the session keeps its own defaults.
_VALID_SESSION_EFFORTS = ("", "low", "medium", "high", "xhigh", "max")


def _agent_models(backend: str) -> tuple[str, ...]:
    """What the composer's model picker may ask for on `backend`: that
    agent's catalog row plus `""` ("no flag"). Claude's row IS
    VALID_DEFAULT_MODELS (agent_backends/claude.py lists the same ids), so a
    Claude create is checked against exactly the set it always was.

    The DISCOVERED ids too, where the cache has them (Copilot's plan list):
    the catalog the composer's picker reads serves that list in place of the
    static row, so a Copilot-only install whose plan carries a model the
    static row does not (a reporter's `claude-opus-5.5`) was offered it by
    the picker and then refused it here with a 400 naming the static ids —
    the same mismatch registry.foreign_model_error already guards against."""
    from fused_render.agent_backends import registry
    own = registry.get(backend)
    ids = list(own.model_ids())
    for m in own.model_ids(discovered=True):
        if m not in ids:
            ids.append(m)
    return ("",) + tuple(ids)


def _session_choice_error(field: str, value, allowed) -> str | None:
    """Why `value` is not an acceptable `field`, or None.

    A 400 rather than a silent fallback: the pickers only ever send members of
    these sets, so anything else is a stale client or a typo in a hand-rolled
    request — and a caller that asked for `opus` and silently got the default
    has been answered with the wrong session, which is worse than a 400. (The
    claude template falls BACK for an unknown permission mode instead, but
    there the safe direction is the strict one; here there is no strict
    direction, only a different model.)"""
    if not isinstance(value, str):
        return f"{field!r} must be a string"
    if value not in allowed:
        return (f"invalid {field} {value!r}: expected one of "
                + ", ".join(repr(v) for v in allowed))
    return None


def _task_error_keys(task_error) -> dict:
    """`task_error` as a response states it: always a sentence or None (every
    page reads it as a string), plus `task_refusal` — the agent refusal's
    whole body when that is why there is no task (`_create_app_task`), else
    None."""
    if isinstance(task_error, dict):
        return {"task_error": str(task_error.get("error") or ""),
                "task_refusal": task_error}
    return {"task_error": task_error, "task_refusal": None}


def _create_app_task(entry_html: str, prompt: str, model: str = "",
                     effort: str = "",
                     images: list[str] | None = None,
                     permission_mode: str = "",
                     backend: str = "claude",
                     strict_mcp: bool = False,
                     origin: str = "") -> tuple[dict | None, str | None]:
    """Create the scaffolding TASK: the prompt, on the app's index.html, due now.

    The seam a test stubs. `schedule.create` is the New task form's own path
    (POST /api/schedule), used with what that form would send for a one-off
    opened from the list with the when-row untouched — `immediate` says the
    time is a default, not a plan, so the calendar draws no chip for it. The
    target is the FILE, not the folder, for the same reason a task on a file
    is: `_outgoing` then names it in the transcript's first turn, which is
    what lets "open this task" land on the page rather than the folder.

    No title: a blank one is the first branch of a precedence the tasks
    endpoint owns (user's title, else Claude Code's own ai-title, else the
    prompt's first line), and pinning the folder name here would beat the
    better name forever. No permission mode: `schedule.create` defaults to
    "auto", the broadest the template offers, and the right one for a turn
    nobody is watching yet — anything the CLI's classifier will not take on
    itself parks a card the Tasks row answers.

    THEN SENT, HERE, AND WAITED FOR. The loop would send it on its own — the
    store write rings it awake — but the caller is about to land the user on
    the new page with the Claude pane open, and that pane can only show a turn
    whose run id it has (template.html's boot: a `run` param re-attaches, a
    bare `_side=claude` with no session shows the landing page). So the entry
    is run now (`schedule.run_now`, the Board's own drag path — the ordinary
    send brought forward, not a second spawn path) and the stored entry is
    read back until it carries a `run_id` or has failed. If the loop got to it
    first, `run_now` says "already claimed" — that is success, not failure:
    the wait below reads the same store either way.

    Returns (entry, error), exactly one set — `error` a sentence, or the
    `BackendRefused` body when the agent is why (`_task_error_keys` states
    either on a response): a task that could not be stored
    must not fail the creation that already succeeded, but the reason rides
    back so the UI is not silent about the prompt going nowhere. An entry that
    was stored but whose send failed comes back as the entry — its own
    `state`/`error` say so, where every task's does.

    `images` (5th, so `/api/apps/new` can pass it positionally) is the
    composer's uploaded attachment paths, handed to `schedule.create` as-is.

    `backend` is which agent runs the turn. `/api/apps/new` passes the one
    the composer chose (resolved and checked enabled there); the App Doctor
    callers leave the default, Claude — their prompts and the doctor's
    skill are Claude's, so they never follow the Preferences
    default, and Claude switched off is the ordinary disabled refusal."""
    try:
        # `permission_mode` "" keeps `schedule.create`'s default ("auto", the
        # broadest).
        entry = schedule.create(
            entry_html, prompt, datetime.now(timezone.utc),
            immediate=True, model=model, effort=effort,
            permission_mode=permission_mode, images=images or None,
            backend=backend or "claude", origin=origin,
            **({"strict_mcp": True} if strict_mcp else {}))
    except schedule.BackendRefused as exc:
        # The agent refusal WHOLE (`reason`, `backend`), not flattened into
        # the sentence below: the page needs `backend_disabled` to point at the
        # right switch. `_task_error_keys` turns it into the response's keys.
        return None, exc.body
    except Exception as exc:  # noqa: BLE001 — the reason belongs in the response
        return None, f"failed to create the app's task: {exc}"
    entry_id = str(entry.get("id") or "")
    try:
        schedule.run_now(entry_id)
    except Exception:  # noqa: BLE001 — the loop still has the entry
        pass
    return _await_sent(entry_id, entry), None


# How long the create call waits for the task's spawn to report a run id.
# spawn_helper is an in-process `_start` call with no timeout of its own
# (D1310); a spawn ordinarily returns in well under a second. Past this the response goes out without a run id and the page lands on
# the file with the pane open on its sessions list, where the run turns up.
_SENT_WAIT_S = 20.0


def _await_sent(entry_id: str, fallback: dict) -> dict:
    """The stored entry once its send has resolved — `run_id` set, or a
    terminal state — else the freshest copy after `_SENT_WAIT_S`."""
    deadline = time.monotonic() + _SENT_WAIT_S
    latest = fallback
    while True:
        for e in schedule.list_entries():
            if str(e.get("id") or "") == entry_id:
                latest = e
                break
        if latest.get("run_id") or latest.get("state") not in (
                schedule.PENDING, schedule.SENDING):
            return latest
        if time.monotonic() >= deadline:
            return latest
        time.sleep(0.2)


@router.post("/api/apps/new")
def api_new_app(body: dict = Body(...), x_fused: str | None = Header(default=None)):
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    return _new_app(body)


def _new_app(body: dict, permission_mode: str = "", origin: str = ""):
    """`api_new_app`'s body past the `X-Fused` guard. `permission_mode` and
    `origin` are the build task's, a seam and not body fields: the desktop's
    own door leaves both empty (the scheduler's default mode, no origin); the
    phone's (`routers/phone_tasks.py`) passes "prompt" and "phone", because a
    phone must never start an unattended run."""
    name = body.get("name")
    name_err = _app_name_error(name)
    if name_err is not None:
        return _error(name_err)
    name = str(name).strip()

    prompt = body.get("prompt", "")
    if not isinstance(prompt, str):
        return _error("'prompt' must be a string")
    # WHICH AGENT BUILDS IT. The composer names one (`backend`), or "" for
    # the catalog's default — an older client that sends neither gets Claude
    # when Claude is on, exactly what it got before the field existed. A
    # PROMPT IS THAT AGENT'S TASK (`_create_app_task`), so with the agent
    # switched off the whole request is refused HERE, with the full disabled
    # body — before the starter is copied or a repo initialised — rather than
    # leaving an app behind whose first turn could never start. (Owner,
    # 2026-10-19: Claude off in Preferences must not close the composer when
    # Copilot is on — building an app follows the agents, not Claude alone.)
    from fused_render.agent_backends import registry
    backend = body.get("backend", "")
    if not isinstance(backend, str) or not registry.is_known(backend):
        return _error(f"invalid backend {backend!r}: expected one of "
                      + ", ".join(repr(b) for b in registry.ORDER))
    backend = backend or registry.default_id()
    if prompt.strip() and not registry.is_enabled(backend):
        return JSONResponse(registry.disabled_error(backend), status_code=400)

    # The composer's model/effort pickers. Both optional and both
    # defaulting to "" — an older client that sends neither gets exactly the
    # session it got before this existed. The model vocabulary is the chosen
    # agent's own catalog row (Claude's is VALID_DEFAULT_MODELS, the same
    # list): a Copilot model on a Claude create, or the reverse, is a 400
    # here and not a spawn that fails on `--model`.
    model = body.get("model", "")
    effort = body.get("effort", "")
    for field, value, allowed in (("model", model, _agent_models(backend)),
                                  ("effort", effort, _VALID_SESSION_EFFORTS)):
        err = _session_choice_error(field, value, allowed)
        if err is not None:
            return _error(err)

    # The composer's pasted/dropped attachments: paths `POST /api/schedule/shot`
    # minted. Shape here, containment + existence through `schedule._images`
    # (the task-shots dir only) — BEFORE the folder is scaffolded, so a stale
    # path is a 400 and not an app with no task.
    images = body.get("images")
    if images is not None and not (
            isinstance(images, list) and all(isinstance(i, str) for i in images)):
        return _error("'images' must be a list of strings")
    if images:
        try:
            schedule._images(images)
        except ValueError as exc:
            return _error(str(exc))

    root = fused_dir()
    dest = os.path.join(root, "app", name)
    if os.path.exists(dest):
        return _error(f"{name!r} already exists in the workspace", status=409)

    os.makedirs(os.path.dirname(dest), exist_ok=True)
    try:
        # ignore .claude: apps carry no skills of their own (D185), and a dev
        # checkout may still hold a stale pre-D185 build copy in the starter.
        shutil.copytree(
            _APP_STARTER_DIR, dest, ignore=shutil.ignore_patterns(".claude")
        )
    except FileExistsError:
        # TOCTOU: dest was created between the exists-check above and here.
        return _error(f"{name!r} already exists in the workspace", status=409)
    except Exception as exc:
        # A partial copy leaves a half-created folder behind; remove it so a
        # retry sees a clean slate and the exists-check stays meaningful.
        shutil.rmtree(dest, ignore_errors=True)
        return _error(f"failed to create app {name!r}: {exc}")
    # The paged listing's snapshot is at most SNAPSHOT_TTL_S behind the disk;
    # the one folder it must never be behind on is the one just created.
    _reset_snapshot()

    # The `.fused/` state folder, before git rather than after: `init_repo`'s
    # boilerplate commit is "the untouched starter", and `.fused/` is not
    # starter content — creating it first means the shared repo's root
    # `.gitignore` (written by `ensure_local_repo`, D626) is already excluding
    # it when the scoped `add -A` runs, instead of the boilerplate commit
    # capturing an empty `data/`/`cache/` pair that later has to be
    # untracked. (The starter kit itself cannot carry the folder: git does not
    # store empty directories, so a copytree of the packaged kit would produce
    # nothing.) Opening the app would create it anyway (`record_app_open`);
    # doing it here means it is there for the scaffolding turn that runs first.
    from fused_render import app_fused_dir

    app_fused_dir.ensure(dest)

    # Refresh the plugin root the scaffolding session below is handed (D216).
    # Startup already synced it; doing it again here repairs a deletion in the
    # window before that session starts. Best-effort inside — never fails
    # creation over a skill copy.
    #
    # The user's own later sessions are covered by the published plugin
    # (user_plugin.py, D492), which is not synced here on purpose: it is a
    # network clone, and a create-app request is not the place for one.
    from fused_render.skill_plugin import export_skill_plugin_env

    export_skill_plugin_env()

    # Version control from birth: one boilerplate commit — the untouched
    # starter, BEFORE any session runs — so the scaffolding turn's work diffs
    # against the boilerplate, not nothing. New apps land under `app/` (owner,
    # 2026-10-11), outside the shared `local` repo (D626), so `init_repo`
    # takes its one-repo-per-app path. Best-effort (no git on the machine
    # still gets a working app).
    from fused_render import app_git, app_id as app_identity

    entry_html = os.path.abspath(os.path.join(dest, "index.html"))
    # Identity from birth too: mint the app's `<meta name="fused-app-id">`
    # into the fresh copy BEFORE the boilerplate commit, so the tag lands in
    # history with the rest of the starter instead of appearing later as an
    # uncommitted server write (export used to mint it, and the stamp then
    # sat dirty until some unrelated commit swept it in). The starter template
    # itself still carries no tag — a fixed id there would be copied into
    # every app; this stamps a fresh one per copy. Best-effort: `ensure`
    # never raises, and an app that could not take the tag is still an app
    # (export mints it later, as before).
    if app_identity.ensure(entry_html, name) is None:
        logger.warning("create app: could not stamp fused-app-id into %s", entry_html)

    app_git.init_repo(dest)

    task, task_error = None, None
    if prompt.strip():
        # Positional through `permission_mode` ("" — the default "auto"): the
        # seam's test stubs take `*rest`.
        task, task_error = _create_app_task(entry_html, prompt, model, effort,
                                            images, permission_mode, backend,
                                            **({"origin": origin} if origin else {}))

    return {
        "path": os.path.abspath(dest),
        "entry_html": entry_html,
        # The scheduled entry carrying the prompt — the same shape GET
        # /api/schedule lists, read back after its send resolved so `run_id`
        # is set when the spawn succeeded (the page attaches the Claude pane
        # to it) and `state`/`error` say so when it did not. None when no
        # prompt was given or the task could not be stored.
        "task": task,
        # Why the task was NOT created — the app itself was created fine, but
        # the UI shouldn't be silent about the prompt going nowhere. None when
        # created, or when there was no prompt. `task_refusal` beside it is the
        # agent refusal's whole body when that is the reason.
        **_task_error_keys(task_error),
    }
