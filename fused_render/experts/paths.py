"""Where experts live on disk.

`root()` is `<workspace>/experts`; each expert's home is a direct child named by its slug; `.state/` beside
them is root state (tokens, trash, `learn/<id>/`, the folder a learning run works in, and `digest/<id>-<pid>/`, the
folder a place's learning run works in). A place (places.py) is a folder `<home>/places/<slug>-<pid>/`. Nothing
here creates a folder, and the predicates are called per transcript by the Tasks page and per start by the project
queue.
"""
from __future__ import annotations

import json
import os
import re
import threading

STATE = ".state"
APP_DIR = ".expert"
MANIFEST = "expert.json"
PLACES = "places"
PLACE_MANIFEST = "place.json"
#: An id the app mints (an expert's, a place's). A place's manifest sits in a folder its own session can write, and
#: the id is joined into paths the app removes (`digest_dir`): only this shape is an id.
ID = re.compile(r"[0-9a-f]{8}")


def root() -> str:
    """`<workspace>/experts`, not created."""
    from fused_render.bots.paths import workspace_dir

    return os.path.join(workspace_dir(), "experts")


def state_root() -> str:
    return os.path.join(root(), STATE)


def learn_dir(spec_id: str) -> str:
    """Where a learning run of `spec_id` works: its own working tree of the home's repository (`history.branch`),
    outside the home so the session loads one charter and one memory. Not created."""
    return os.path.join(state_root(), "learn", spec_id)


def spec_of_learn(path: str) -> str | None:
    """The id of the expert whose learning run works in `path`, else None. Pure string test."""
    base = os.path.normpath(os.path.join(state_root(), "learn"))
    p = os.path.normpath(os.path.abspath(os.path.expanduser(path))) if path else ""
    return (p[len(base) + 1:].split(os.sep, 1)[0] or None) if p.startswith(base + os.sep) else None


def digest_dir(spec_id: str, pid: str) -> str:
    """Where the learning run of place `pid` of expert `spec_id` works (place_learn.py). Not created."""
    return os.path.join(state_root(), "digest", f"{spec_id}-{pid}")


def place_of_digest(path: str) -> tuple[str, str] | None:
    """`(expert id, place id)` when `path` is, or is inside, a place's learning-run folder, else None. Pure string
    test."""
    base = os.path.normpath(os.path.join(state_root(), "digest"))
    p = os.path.normpath(os.path.abspath(os.path.expanduser(path))) if path else ""
    if not p.startswith(base + os.sep):
        return None
    spec_id, _, pid = p[len(base) + 1:].split(os.sep, 1)[0].rpartition("-")
    return (spec_id, pid) if spec_id and ID.fullmatch(pid) else None


def place_of_path(path: str) -> tuple[str, str] | None:
    """`(expert id, place folder)` when `path` is, or is inside, a place's folder `<home>/places/<name>/`, else
    None. One cached manifest read (`spec_of_path`); the place's own manifest is not read."""
    if not is_inside_root(path):
        return None
    r = os.path.normpath(root())
    parts = os.path.normpath(os.path.abspath(os.path.expanduser(path)))[len(r):].lstrip(os.sep).split(os.sep)
    if len(parts) < 3 or parts[1] != PLACES or not parts[2] or parts[2].startswith("."):
        return None
    spec_id = spec_of_path(os.path.join(r, parts[0]))
    return (spec_id, os.path.join(r, parts[0], PLACES, parts[2])) if spec_id else None


# Keyed by the root too, since tests (and FUSED_RENDER_DIR) move the workspace.
_HOMES: dict[tuple[str, str], str] = {}
_SPEC_OF: dict[tuple[str, str], str | None] = {}
_LOCK = threading.Lock()


def _reset() -> None:
    """Forget cached lookups (tests, and after a create/delete)."""
    with _LOCK:
        _HOMES.clear()
        _SPEC_OF.clear()


def _manifest_id(folder: str) -> str | None:
    try:
        with open(os.path.join(folder, MANIFEST), encoding="utf-8") as f:
            sid = json.load(f).get("id")
    except (OSError, ValueError, AttributeError):
        return None
    return sid if isinstance(sid, str) and sid else None


def scan() -> dict[str, str]:
    """`{id: home}` for every home under the root."""
    r = root()
    try:
        names = os.listdir(r)
    except OSError:
        return {}
    out = {}
    for name in names:
        sid = None if name.startswith(".") else _manifest_id(os.path.join(r, name))
        if sid:
            out[sid] = os.path.join(r, name)
    return out


def home(spec_id: str) -> str:
    """The home folder of `spec_id` (homes are named by slug, so the map is read from the manifests; a miss
    rescans). An unknown id answers `<root>/<id>`, a folder that does not exist."""
    r = root()
    with _LOCK:
        hit = _HOMES.get((r, spec_id))
    if hit and os.path.isfile(os.path.join(hit, MANIFEST)):
        return hit
    found = scan()
    with _LOCK:
        for sid, folder in found.items():
            _HOMES[(r, sid)] = folder
    return found.get(spec_id) or os.path.join(r, spec_id)


def hidden_from_tasks(cwd: str) -> bool:
    """A session whose cwd is inside the experts root is never a task, once the root exists. Never raises."""
    try:
        return bool(cwd) and is_inside_root(cwd) and os.path.isdir(root())
    except Exception:  # noqa: BLE001 — "cannot tell" must not hide a task
        return False


def is_inside_root(path: str) -> bool:
    """Pure string test: is `path` the root or inside it? No disk access."""
    if not path:
        return False
    r = os.path.normpath(root())
    p = os.path.normpath(os.path.abspath(os.path.expanduser(path)))
    return p == r or p.startswith(r + os.sep)


def spec_of_path(path: str) -> str | None:
    """The id of the expert whose home contains `path`, else None (cached per top folder)."""
    if not is_inside_root(path):
        return None
    r = os.path.normpath(root())
    rel = os.path.normpath(os.path.abspath(os.path.expanduser(path)))[len(r):].lstrip(os.sep)
    top = rel.split(os.sep, 1)[0]
    if not top or top.startswith("."):
        return None
    key = (r, top)
    with _LOCK:
        if _SPEC_OF.get(key):
            return _SPEC_OF[key]
    sid = _manifest_id(os.path.join(r, top))
    with _LOCK:
        _SPEC_OF[key] = sid
    return sid


def inside_a_home(path: str) -> bool:
    """`path` inside an expert's home (`project_queue.queue_key`). The string test runs first so a path nowhere
    near the root costs no manifest read."""
    return is_inside_root(path) and spec_of_path(path) is not None
