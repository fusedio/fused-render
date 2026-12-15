"""A character's history: its home is one git repository that only the app commits to.

    "Created"                     store.create
    "Settings"                    the manifest, a charter
    "Moved into <canvas>"         a new resident
    "Chat in <canvas>: <words>"   a clean turn of a resident's chat that changed its files
    "<Kind> memory: <place>"      a place's learning run (learn.py; "Canvas memory: <canvas>"), its reply as the body
    "Learned"                     the cross-canvas run, its reply as the body
    "You edited <what>"           a hand edit from the pane

The Learned list (`changes`) is the log of the commits that touched knowledge: the character's memory.md and
skills, and each resident's memory.md. The git plumbing (no hooks, no signing, the repository's config cleaned
before each commit) is the experts' (`experts/history.py`).
"""
from __future__ import annotations

import logging
import os
import re
import shutil
import subprocess
from typing import Sequence

from fused_render.characters import paths
from fused_render.experts.history import _git, _lock, _sanitize_repo, available, plain  # noqa: F401

logger = logging.getLogger(__name__)

KINDS = (("Learned", "learned"), ("Chat in ", "chat"), ("You edited", "edit"))
#: A place's learning run, whatever kind of place (D1688). The feed still calls its kind "canvas": the pane's word.
_PLACE_MEMORY = re.compile(r"[A-Z][a-z]+ memory: ")
_KNOWLEDGE = re.compile(r"^(memory\.md|skills/.+|skills\.json|residents/[^/]+/memory\.md)$")


def init(home: str) -> None:
    if not available():
        return
    try:
        _git(home, "init", "-q", check=True)
    except (OSError, subprocess.SubprocessError):
        logger.warning("characters: git init failed in %s", home, exc_info=True)
        return
    commit(home, "Created")


def commit(home: str, message: str, only: Sequence[str] = (".",)) -> bool:
    """Commit what changed in the home under `only` (paths relative to it); True when a commit was made. Never
    raises."""
    if not available() or not os.path.isdir(os.path.join(home, ".git")):
        return False
    try:
        with _lock(home):
            _sanitize_repo(home)
            _git(home, "add", "-A", "--", *only, check=True)
            if _git(home, "diff", "--cached", "--quiet").returncode:
                _git(home, "commit", "-q", "-m", message, check=True)
                return True
    except (OSError, subprocess.SubprocessError):
        logger.warning("characters: commit failed in %s", home, exc_info=True)
    return False


def head(home: str) -> str:
    """The home's newest commit, short ("" without git): the version of the knowledge a session was given."""
    if not available() or not os.path.isdir(os.path.join(home, ".git")):
        return ""
    try:
        return _git(home, "rev-parse", "--short", "HEAD").stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def merge_lines(current: str, base: str, new: str) -> str | None:
    """`new` (a run's rewrite of `base`) put together with `current` (what the file holds now, when someone else
    changed it meanwhile): both sides' lines are kept (`git merge-file --union`; one fact per line). None when it
    cannot be done."""
    import tempfile

    if not available():
        return None
    with tempfile.TemporaryDirectory() as tmp:
        names = []
        for name, text in (("current", current), ("base", base), ("new", new)):
            p = os.path.join(tmp, name)
            with open(p, "w", encoding="utf-8", newline="\n") as fh:
                # One fact per line: a side whose last line has no newline would otherwise differ from the same
                # line on the other side, and the union would keep both.
                fh.write(text if text.endswith("\n") or not text else text + "\n")
            names.append(p)
        try:
            # An absolute git and close_fds=False keep CPython on posix_spawn (test_git_posix_spawn.py).
            res = subprocess.run([shutil.which("git") or "git", "merge-file", "--union", "-p", *names],
                                 capture_output=True, text=True,
                                 encoding="utf-8", errors="replace", timeout=30, close_fds=False)
        except (OSError, subprocess.SubprocessError):
            return None
        return res.stdout if res.returncode >= 0 and res.returncode < 127 else None


def memory_subject(kind: str | None, name: str) -> str:
    return f"{(kind or 'place').capitalize()} memory: {name}"


def _kind(subject: str) -> str:
    if _PLACE_MEMORY.match(subject):
        return "canvas"
    return next((k for prefix, k in KINDS if subject.startswith(prefix)), "settings")


def _canvas(subject: str) -> str:
    m = _PLACE_MEMORY.match(subject)
    if m:
        return subject[m.end():]
    m = re.match(r"Chat in (.+?): ", subject)
    return m.group(1) if m else ""


def changes(home: str, cap: int = 200) -> list[dict]:
    """`[{sha, at, kind, label, canvas, said}]`, newest first: every commit that touched knowledge, the bookkeeping
    ones (Created, Settings, Moved into) left out."""
    if not available() or not os.path.isdir(os.path.join(home, ".git")):
        return []
    rows = []
    log = _git(home, "log", "--no-renames", f"-{cap * 3}", "--format=%x1e%H%x1f%ct%x1f%s%x1f%b%x1d", "--name-only").stdout
    for block in log.split("\x1e")[1:]:
        head_, _, files = block.partition("\x1d")
        sha, at, subject, body = (head_.split("\x1f", 3) + ["", "", ""])[:4]
        kind = _kind(subject)
        touched = any(_KNOWLEDGE.match(p.strip()) for p in files.splitlines())
        if kind == "settings" or not (touched or kind in ("learned", "canvas")):
            continue
        rows.append({"sha": sha, "at": float(at or 0), "kind": kind, "label": subject, "canvas": _canvas(subject),
                     "said": plain(body)})
        if len(rows) >= cap:
            break
    return rows


def diff(home: str, sha: str) -> dict | None:
    """One commit of the home: `{sha, at, kind, label, canvas, said, diff}`; `diff` is its hunks over the knowledge
    files, each file headed by a `### <path>` line. None for anything that is not a commit of the home."""
    if not re.fullmatch(r"[0-9a-f]{7,40}", sha or "") or not available() \
            or not os.path.isdir(os.path.join(home, ".git")):
        return None
    with _lock(home):
        _sanitize_repo(home)
    meta = _git(home, "show", "-s", "--format=%H%x1f%ct%x1f%s%x1f%b", sha)
    if meta.returncode:
        return None
    full, at, subject, body = (meta.stdout.split("\x1f", 3) + ["", "", ""])[:4]
    res = _git(home, "show", "--format=", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", sha, "--",
               "memory.md", "skills", "residents")
    out, keep = [], False
    for ln in res.stdout.splitlines():
        if ln.startswith("diff --git "):
            name = ln.split(" b/", 1)[-1]
            keep = bool(_KNOWLEDGE.match(name)) and name != "skills.json"
            if keep:
                out.append("### " + name)
            continue
        if keep and (ln.startswith("@@") or (ln[:1] in "+- " and not ln.startswith(("+++", "---")))):
            out.append(ln)
    return {"sha": full.strip(), "at": float(at or 0), "kind": _kind(subject), "label": subject,
            "canvas": _canvas(subject), "said": body.strip(), "diff": "\n".join(out)}


def turn_ended(target: str, session_id: str) -> bool:
    """`agent._poll`'s call after a clean turn of any session. True when the turn belongs to a character (the
    agent then commits nothing of its own):

    - a learning run's turn (its folder is under `.state/`): marked finished, for its watcher to land;
    - a turn of a resident's chat: the conversation is noted for the canvas's next learning run, and what it
      changed in the home is committed;
    - a task's turn in a canvas clone: noted for that canvas's resident (made when missing). False: the task's
      own folder commit goes ahead."""
    from fused_render.characters import learn, sources, store

    if not target or not session_id:
        return False
    scratch = paths.scratch_of(target)
    if scratch is not None:
        learn.ended(scratch[0], scratch[1], session_id)
        return True
    rid = paths.resident_of_path(target)
    if rid:
        c, r = store.resident(rid)
        if r is None:
            return True
        sources.note(r, session_id, r.home, "chat")
        words = sources.title(r, session_id)
        commit(c.home, f"Chat in {r.place.get('name')}: {words}", [os.path.relpath(r.home, c.home)])
        return True
    if paths.is_inside_root(target):
        return True
    c = store.for_scope("canvas")
    if c is None:
        return False
    canvas = store.canvas_of(target)
    if canvas is None:
        return False
    sources.note(store.ensure_resident(c, canvas), session_id, target, "task")
    return False
