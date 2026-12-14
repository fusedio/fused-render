"""Where characters live on disk.

    <workspace>/characters/
      .state/
        tokens.json            session tokens of the residents' tool server (launch.py)
        digest/<rid>/          the folder a canvas's learning run works in, while it runs (learn.py)
        distill/<cid>/         the folder the cross-canvas run works in, while it runs
        plugin/<cid>/          the character's skills as a Claude Code plugin, rebuilt per start (plugin.py)
        trash/
      <slug>/                  a character's home: one git repository, committed only by the app
        character.json         the manifest
        memory.md              what holds across canvases, one fact per line
        skills/<name>/SKILL.md its skills (shipped, learned, the user's)
        skills.json            per-skill bookkeeping: origin, off, when it was learned
        lessons/*.md           lessons the canvases' runs sent up, waiting for the cross-canvas run
        lessons-archive/
        residents/<folder>/    the character in ONE canvas (store.Resident)
          resident.json        the manifest: which canvas
          CLAUDE.md            the charter (the app's text), importing memory.md
          memory.md            what it knows about this canvas
          inbox/*.md           notes tasks sent it, waiting for the canvas's run
          inbox-archive/
          .claude/settings.json
          .resident/state.json the app's state (not in git): the chat, the conversations it learns from
        .character/state.json  the app's state (not in git): the learning cycle
        .gitignore

Nothing here creates a folder. The predicates are pure string tests (plus one manifest read, cached), since the
Tasks listing calls them per transcript.
"""
from __future__ import annotations

import json
import re
import os
import threading

STATE = ".state"
MANIFEST = "character.json"
RESIDENT_MANIFEST = "resident.json"
RESIDENTS = "residents"
APP_DIR = ".character"
RES_APP_DIR = ".resident"


def root() -> str:
    """`<workspace>/characters`, not created."""
    from fused_render.bots.paths import workspace_dir

    return os.path.join(workspace_dir(), "characters")


def state_root() -> str:
    return os.path.join(root(), STATE)


def digest_dir(rid: str) -> str:
    return os.path.join(state_root(), "digest", rid)


def distill_dir(cid: str) -> str:
    return os.path.join(state_root(), "distill", cid)


def plugin_dir(cid: str) -> str:
    return os.path.join(state_root(), "plugin", cid)


def _norm(path: str) -> str:
    return os.path.normpath(os.path.abspath(os.path.expanduser(path)))


def is_inside_root(path: str) -> bool:
    """Pure string test: is `path` the root or inside it? No disk access."""
    if not path:
        return False
    r = os.path.normpath(root())
    p = _norm(path)
    return p == r or p.startswith(r + os.sep)


def hidden_from_tasks(cwd: str) -> bool:
    """A session whose cwd is inside the characters root (a resident's chat, a learning run) is never a task, once
    the root exists. Never raises."""
    try:
        return bool(cwd) and is_inside_root(cwd) and os.path.isdir(root())
    except Exception:  # noqa: BLE001 — "cannot tell" must not hide a task
        return False


def inside_a_home(path: str) -> bool:
    """`path` is inside the root (a resident's home, a run's folder): such a project has no queue of its own and
    lists no sessions as a folder's chats."""
    return is_inside_root(path)


def scratch_of(path: str) -> tuple[str, str] | None:
    """`("digest", rid)` or `("distill", cid)` when `path` is a learning run's folder, else None. String test."""
    base = os.path.normpath(state_root())
    p = _norm(path) if path else ""
    if not p.startswith(base + os.sep):
        return None
    parts = p[len(base) + 1:].split(os.sep)
    if len(parts) >= 2 and parts[0] in ("digest", "distill") and parts[1]:
        return parts[0], parts[1]
    return None


_ID = re.compile(r"[0-9a-f]{8}")


def _read_id(path: str) -> str | None:
    try:
        with open(path, encoding="utf-8") as f:
            got = json.load(f).get("id")
    except (OSError, ValueError, AttributeError):
        return None
    # A manifest sits in a folder its own session can write, and the id is joined into paths the app removes
    # (`digest_dir`): only the shape the app itself mints is an id.
    return got if isinstance(got, str) and _ID.fullmatch(got) else None


def scan() -> dict[str, str]:
    """`{character id: home}` for every home under the root."""
    r = root()
    try:
        names = sorted(os.listdir(r))
    except OSError:
        return {}
    out = {}
    for name in names:
        cid = None if name.startswith(".") else _read_id(os.path.join(r, name, MANIFEST))
        if cid:
            out[cid] = os.path.join(r, name)
    return out


def scan_residents(home: str) -> dict[str, str]:
    """`{resident id: folder}` for one character's home."""
    base = os.path.join(home, RESIDENTS)
    try:
        names = sorted(os.listdir(base))
    except OSError:
        return {}
    out = {}
    for name in names:
        rid = None if name.startswith(".") else _read_id(os.path.join(base, name, RESIDENT_MANIFEST))
        if rid:
            out[rid] = os.path.join(base, name)
    return out


_CACHE: dict[tuple[str, str], str | None] = {}
_LOCK = threading.Lock()


def _reset() -> None:
    with _LOCK:
        _CACHE.clear()


def resident_of_path(path: str) -> str | None:
    """The id of the resident whose home contains `path`, else None (cached per folder)."""
    if not is_inside_root(path):
        return None
    r = os.path.normpath(root())
    parts = _norm(path)[len(r):].lstrip(os.sep).split(os.sep)
    if len(parts) < 3 or parts[0].startswith(".") or parts[1] != RESIDENTS:
        return None
    folder = os.path.join(r, parts[0], RESIDENTS, parts[2])
    key = (r, folder)
    with _LOCK:
        if _CACHE.get(key):
            return _CACHE[key]
    rid = _read_id(os.path.join(folder, RESIDENT_MANIFEST))
    with _LOCK:
        _CACHE[key] = rid
    return rid
