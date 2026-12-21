"""Shared fixtures for tests/test_characters_*.py: each does `from _characters_conftest import *`.

* `app_home`, `client` (from `_bots_conftest`): a per-test FUSED_RENDER_HOME and workspace, so
  `<workspace>/characters/` is fresh per test.
* `characters_env` (autouse): a git identity; the Canvases feature on and its clones under the test's own
  `canvas/` folder; the agent module's transcript store and run dirs under the test's folder (never the
  developer's `~/.claude` or the shared run root a dev server uses); the package's process-wide caches reset.
* `make_character()`, `make_clone(name)`: a character through `store.create`, a canvas clone on disk.
* `write_transcript(target, sid, rows)` with `user()`, `said()`, `tool()`, `result()`: a hand-written Claude
  Code transcript where the agent would look for that session.
* `api`: FastAPI's TestClient on the real `create_app()` (lifespan off: no seed, no scheduler).

Nothing here runs `claude`: `FUSED_RENDER_CLAUDE_BIN` points at a missing file (`app_home`), and the learning
tests replace `learn._spawn`.
"""
from _bots_conftest import *  # noqa: F401,F403 — app_home, client, Client
import json
import os
import shutil
import subprocess
import time

import pytest

needs_git = pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")
ABOUT = "the bot that lives in each of your canvases"
TOML = 'type = "canvas"\nversion = 2\nname = "{name}"\n\n[canvas]\nedges = []\n'
#: Transcripts are written this old: `sources.discover` leaves a file touched in the last 5 s alone (still
#: being written), and a test must not sleep past that.
OLD_S = 120


@pytest.fixture(autouse=True)
def characters_env(app_home, tmp_path, monkeypatch):
    from fused_render.characters import learn, paths, sources, tasks
    from fused_render.claude_agent import agent_module
    from fused_render.shell import prefs

    # The per-test HOME has no ~/.gitconfig.
    for var in ("GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME"):
        monkeypatch.setenv(var, "test")
    for var in ("GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL"):
        monkeypatch.setenv(var, "test@example.invalid")
    monkeypatch.setenv("FUSED_RENDER_CANVASES_DIR", str(tmp_path / "canvas"))
    monkeypatch.delenv("FUSED_RENDER_ORIGIN", raising=False)
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)
    agent = agent_module()
    monkeypatch.setattr(agent, "PROJECTS", str(tmp_path / "claude-projects"))
    monkeypatch.setattr(agent, "RUNS", str(tmp_path / "runs"))
    monkeypatch.setattr(learn, "_RUNNING", {})
    monkeypatch.setattr(sources, "_SEEN", {})
    monkeypatch.setattr(tasks, "_WATCHING", set())
    paths._reset()
    yield
    paths._reset()


def make_character(key="canvas", name="Canvas Bot", about=ABOUT, **kw):
    from fused_render.characters import store

    return store.create(key, name, about, **kw)


def make_clone(name="alpha", env="prod", marker=None, sync="live", toml=True):
    """A canvas clone at `<canvases base>/<env>/user/<name>`; `marker`: the collection id its
    `.fused-canvas.json` carries (none written when None)."""
    from fused_render import canvas_marker, canvases

    folder = os.path.join(canvases.clones_root(env), name)
    os.makedirs(folder, exist_ok=True)
    if toml:
        with open(os.path.join(folder, "canvas.toml"), "w", encoding="utf-8") as fh:
            fh.write(TOML.format(name=name))
    if marker is not None:
        with open(os.path.join(folder, canvas_marker.MARKER_NAME), "w", encoding="utf-8") as fh:
            json.dump({"version": 1, "sync": sync, "scope": "user", "id": marker, "name": name}, fh)
    return folder


def resident_in(c, name="alpha", **kw):
    """`(resident, clone folder)`: the character's resident in a new clone `name`."""
    from fused_render.characters import store

    clone = make_clone(name, **kw)
    return store.ensure_resident(c, store.canvas_of(clone)), clone


# -------------------------------------------------------------- transcripts ---
def _row(kind, content, **extra):
    return {"type": kind, "timestamp": "2026-12-01T10:00:00Z", "message": {"role": kind, "content": content}, **extra}


def user(text, **extra):
    return _row("user", text, **extra)


def said(text, **extra):
    return _row("assistant", [{"type": "text", "text": text}], **extra)


def tool(name, **inp):
    return _row("assistant", [{"type": "tool_use", "id": "t1", "name": name, "input": inp}])


def result(text, error=False):
    return _row("user", [{"type": "tool_result", "tool_use_id": "t1", "content": text, "is_error": error}])


def write_lines(path, rows, age=OLD_S, mode="w"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, mode, encoding="utf-8") as fh:
        for r in rows:
            fh.write((r if isinstance(r, str) else json.dumps(r)) + "\n")
    stamp = time.time() - age
    os.utime(path, (stamp, stamp))
    return path


def write_transcript(target, sid, rows, age=OLD_S, mode="w"):
    """The transcript of session `sid` started in `target`, where `transcripts.path` looks for it."""
    from fused_render.characters import transcripts

    return write_lines(transcripts.path(target, sid), rows, age, mode)


# ---------------------------------------------------------------------- git ---
def git(home, *args):
    return subprocess.run(["git", "-C", home, *args], capture_output=True, text=True, check=True).stdout


def subjects(home):
    """The home's commit subjects, newest first."""
    return git(home, "log", "--format=%s").splitlines()


def dirty(home):
    """What the home's repository holds uncommitted (ignored files left out)."""
    return git(home, "status", "--porcelain").splitlines()


# --------------------------------------------------------------------- http ---
@pytest.fixture
def api(tmp_path, monkeypatch):
    """`call(method, path, body=None, fused=True) -> (status, json)` on the real app. No task listing behind it:
    the rows' task counts ask `/api/tasks` over HTTP, and no server is listening."""
    from fastapi.testclient import TestClient

    from fused_render.bots import tasktools
    from fused_render.characters import store
    from fused_render.server import create_app

    monkeypatch.setattr(tasktools, "rows", lambda bot_id="": [])
    monkeypatch.setattr(store, "live_runs", lambda folder: [])
    start = tmp_path / "start"
    start.mkdir()
    tc = TestClient(create_app(start_dir=str(start)))

    def call(method, path, body=None, fused=True):
        headers = {"X-Fused": "1"} if fused else {}
        res = tc.request(method, path, json=body, headers=headers) if body is not None \
            else tc.request(method, path, headers=headers)
        try:
            return res.status_code, res.json()
        except ValueError:
            return res.status_code, res.text
    return call


__all__ = ["app_home", "client", "Client", "characters_env", "needs_git", "ABOUT", "TOML", "OLD_S",
           "make_character", "make_clone", "resident_in", "user", "said", "tool", "result", "write_lines",
           "write_transcript", "git", "subjects", "dirty", "api"]
