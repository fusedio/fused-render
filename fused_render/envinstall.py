"""The project-venv install loader for the fused engine (SPEC PY-18).

A script in a folder with no `pyproject.toml` runs on the app's own interpreter
and installs nothing (PY-17). A folder that DOES declare `[project].dependencies`
— geotiff's imagecodecs and pyproj, pano's py360convert, the pandocs, and since
D276 the geo stacks of `map`, `vector` and `geometry_editor`, and
`pdf_studio`'s pymupdf/pikepdf — needs a
real download, and `fused.runPython` has roughly a 30-second budget. A build
that overruns it used to surface as a timeout or an opaque `EngineError` with
the resolver's real complaint buried inside, which is the worst possible answer
to "you need a package you don't have".

So the build moves off the request path entirely, in the shape
`templates/docs/install_worker.py` already uses for the typst download (one
pattern in this repo, not two):

  1. `/api/run` pre-flight: project declared + venv absent or stale ->
     `needs_install` with the venv key and the project. Nothing blocks.
  2. `POST /api/env/install` -> `start()` spawns a **detached** worker
     (`_env_install_worker.py`) that runs `uv sync` and writes `progress.json`.
  3. `GET /api/env/progress?key=` -> `progress()`, polled by the page shell.
  4. `POST /api/env/cancel` -> `cancel()`, by the pid the worker recorded.

Two things this module must never get wrong:

**The key is the project folder's, and it is OURS.** `venv_key_for` delegates to
`projectenv`, which hashes the folder's absolute path; where the venv itself
lives is `projectenv.venv_dir_for`'s call, not this module's or the backend's —
`<project_dir>/.venv` for a folder this app can write to, `<home_dir()>/venvs/
<key>` for one it cannot (a read-only in-package runner folder, an unwritable
mount, `FUSED_RENDER_VENV_IN_TREE=0`). That is why nothing here reaches for
upstream's `_venvs_path` any more, and why the split does not matter to it: we
build the environment with `uv sync` and hand the resulting interpreter to the
backend as `interpreter=`, so upstream never has to agree with us about a
directory, in either case. What it DOES still have to agree with us about is
the base interpreter (`_python_executable`), and that one attribute is still
read off the live backend rather than restated.

**Errors are verbatim.** uv's own stderr is written into `progress.json`
unchanged. "No solution found ... imagecodecs has no wheels with a matching
platform tag" is the whole reason this flow is visible; a generic message would
leave the user exactly where they started.

Progress granularity is deliberately coarse. `uv sync` runs behind
`capture_output=True`, so its per-package progress cannot be streamed;
`STAGES` names what is actually observable and nothing here invents a
percentage implying more resolution than that.

Scope is **per-folder** (SPEC PY-16), which is the sharing D173 deferred: one
venv per project root, shared by every `.py` under it however deep. A page
calling five scripts from one project installs once.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from typing import Any

from fused_render import _platform

logger = logging.getLogger(__name__)

# `projectenv.venv_key_for` returns sha256(...)[:16], so every real key is 16
# lowercase hex characters. Matched with `fullmatch`, not `match` against `^...$`: `$` also
# matches just before a trailing newline, so "<key>\n" would validate and reach
# os.path.join as a different progress directory than "<key>". No traversal, but
# the anchoring this value's whole safety story rests on has to be real.
_KEY_RE = re.compile(r"[0-9a-f]{16}")

# The marker written once a venv is complete. A directory without it is
# half-built — a `uv sync` that died mid-download leaves a real directory with a
# real `bin/python` in it — so this, not the directory's existence, is what
# "installed" means. The name is upstream's (`.openfused-ready`) and stays that
# way deliberately: the file means the same thing here, and a second spelling
# for one concept is a second thing to explain.
READY_MARKER = ".openfused-ready"

# Every stage the worker can report, in order. Coarse on purpose: see the module
# docstring. `spawn` is written by start() so the first poll after the click has
# something to show even before the worker's first write lands.
STAGES = ("spawn", "python", "create", "install", "done")

# Percent per stage. Numbers that mark which step is running, NOT a continuous bar:
# the gaps after `python` and after `install` are both honestly unmeasurable here —
# downloads whose length we cannot see. `python` sits before `create` because the
# interpreter has to exist before anything can be built from it, and `runtime.js`
# reads position in STAGES to decide what is behind and what is ahead.
STAGE_PCT = {"spawn": 0, "python": 5, "create": 10, "install": 25, "done": 100}

# The Python version every script venv is built on (D214).
#
# Pinned, and pinned to a version the app ALREADY ships, because the base
# interpreter decides which wheels exist. Before this, the backend inherited
# whatever interpreter ran the server (`_python_executable()` -> None ->
# `sys.executable`), so a checkout whose venv uv had built on 3.14 resolved every
# script venv against cp314 — and a script wanting tensorflow, which publishes no
# cp314 wheels, was an unresolvable dead end that no rebuild could repair. The
# error came from uv and named the real cause, but nothing in the flow could act
# on it.
#
# 3.12 and not 3.13: all three installers already ship 3.12 (`python@3.12` in
# build_dmg.sh, `uv python install 3.12` in build_linux_appimage.sh and
# build_windows_installer.ps1), so pinning here needs no packaging change, and
# both run paths — script venvs and the header-less app interpreter — end up on
# one version instead of two.
#
# Deliberately NOT paired with uv's `--prerelease=allow`, which was considered for
# the same bug: that flag is not "only when nothing else resolves" (that is
# `if-necessary`) but "consider prereleases for every package", and since uv
# prefers the highest compatible version it would resolve e.g. tensorflow
# 2.21.0rc1 over stable 2.20.0. Shipping release-candidate scientific libraries to
# every user of every app, to work around an interpreter choice, is worse than the
# bug. On 3.12 the flag is moot anyway.
SCRIPT_PYTHON_VERSION = "3.12"
_SCRIPT_PYTHON_VERSION_INFO = tuple(int(p) for p in SCRIPT_PYTHON_VERSION.split("."))

# Escape hatch and test seam: an explicit interpreter to build script venvs from.
# Mirrors `engine._APP_PYTHON_ENV`, and like it the value is still PROBED — an
# override that is not a usable 3.12 is a misconfiguration to refuse.
_SCRIPT_PYTHON_ENV = "FUSED_RENDER_SCRIPT_PYTHON"

# Budget for one interpreter probe (and for `uv python find`). Same 5s, and the
# same reasoning, as `_VENV_PROBE_TIMEOUT_S`: cold start on a slow volume is why
# it is not 1s, not why it would be 60.
_SCRIPT_PYTHON_TIMEOUT_S = 5

# The cached `(interpreter, ready)` resolution; `_UNRESOLVED` until first asked.
# A sentinel rather than None because None is a MEANINGFUL answer here ("build
# from ours"), so it cannot double as "not yet measured".
_UNRESOLVED = object()
_script_python: object = _UNRESOLVED
_script_python_lock = threading.Lock()

# The progress key the interpreter download reports under (D214).
#
# A fixed, key-SHAPED constant rather than a venv key, because this is the one
# state where a venv key genuinely cannot be computed: `progress.json` lives under
# the key, the key folds in the base interpreter, and the base interpreter is
# exactly what is missing. Deriving one from whatever interpreter happens to be
# running would name the directory of a venv nobody will ever build — and the real
# install, once 3.12 lands, would report somewhere else entirely, leaving the page
# polling a file that never changes again.
#
# Key-shaped so `valid_key`, `progress_dir`, `progress()` and `cancel()` all work on
# it unchanged: the interpreter download is a different THING to install, not a
# different mechanism for reporting one.
PYTHON_BOOTSTRAP_KEY = hashlib.sha256(
    b"fused-render:script-python-bootstrap"
).hexdigest()[:16]

# How long a claim with no progress record yet is assumed to belong to a caller
# still inside `Popen` (see _claim_is_stale). Normally microseconds; this only has
# to exceed a slow spawn. Short, because the window it also covers — the server
# dying between claiming and writing — should self-heal rather than wedge the key.
_CLAIM_GRACE_S = 30


# Worker pids THIS process spawned and has not yet reaped — the only pids
# `_pid_alive` may `waitpid` on. See `_pid_alive` for why a pid out of
# `progress.json` is not enough: it can name a recycled pid now belonging to
# another of the server's children, and reaping that one is how a live child
# comes to report exit status 0.
#
# In-process and deliberately NOT persisted alongside the record. A persisted
# owner pid would still need a boot identity to survive server-pid reuse, and it
# would still be answering the wrong question: what makes a reap safe is that the
# pid is OUR child, and a pid stops being that the moment this process exits (the
# kernel reparents its orphans to init, which reaps them). So the in-memory set
# is not an approximation of provenance — it is exactly it.
_SPAWNED: set[int] = set()

# How a worker we reaped actually died — `pid -> os.waitpid` status — kept just
# long enough for `_crash_diagnosis` to read it, which is the very next thing
# `_recorded_progress` does after the reap.
#
# The status is the ONLY place the difference between "killed" and "failed"
# actually exists. Everything else is inference from absence: an empty
# `worker.log` says the worker wrote nothing, which was the old diagnosis and
# left the user picking between an OOM kill, a cancel, a quit and a sleeping
# machine. A signal number says which.
#
# Bounded because a long-lived server spawns many installers and none of these
# entries is load-bearing once its record has been read: `_ENDINGS_KEPT` most
# recent, oldest evicted, and a miss simply falls back to the older wording.
_ENDINGS: dict[int, int] = {}
_ENDINGS_KEPT = 32
_ENDINGS_LOCK = threading.Lock()

# Backend attributes the loader reads to stay in step with it. Named here so
# `test_the_backend_attributes_this_module_reads_still_exist` can pin them.
#
# `_venvs_path` used to be here too and is deliberately gone: project venvs are
# built by `uv sync` and handed to the backend as `interpreter=`, wherever
# `projectenv.venv_dir_for` puts them (in the project itself, or under our own
# home dir for the folders that cannot hold one), so there is no longer a
# directory the two sides have to agree on. `_python_executable` remains,
# because the base interpreter still has to be the one the backend was
# constructed with.
BACKEND_ATTRS = ("_python_executable",)

# venv directory -> "does its own python actually run" (D212). Populated by
# `_venv_is_usable`, which is the ONLY reader/writer, and dropped by
# `is_installed` when the marker goes away. In-process and never persisted: the
# thing it remembers is a property of THIS machine's filesystem as it is right
# now, and a persisted verdict would need its own invalidation story to avoid
# becoming the very stale-forever fact the marker already was.
_VALIDATED: dict[str, bool] = {}

# venv directory -> how many times its verdict has been discarded, i.e. which
# GENERATION of that directory the cache is allowed to describe. Bumped by
# `_discard_verdict`, the only way an entry leaves `_VALIDATED`.
#
# This exists because the probe runs outside the lock (see `_venv_is_usable`), so a
# verdict can be measured against a venv that is destroyed before it is stored. The
# invariant it buys is small and absolute: **a verdict is only ever cached against
# the generation it judged.** Without it the cache could hold an answer about a
# directory that no longer exists, attached to whatever replaced it under the same
# key — the same defect class as caching an inconclusive probe, where the cache ends
# up answering a question nobody asked it and nothing ever re-asks.
#
# Deliberately not leaning on `_REBUILD_ATTEMPTED` to absorb that instead: the
# rebuild budget is a POLICY (D212 records it as one, and policies get tuned), and
# quietly making it double as the staleness backstop means a later change to the
# budget resurfaces staleness somewhere unrelated to the change that caused it.
_GENERATION: dict[str, int] = {}

# Bumped by `reset_venv_validation_cache`, and folded into every generation read
# (`_generation_of`). A per-directory counter alone cannot express "invalidate
# everything", because a probe on its first look at a venv has no entry to bump —
# and that is the majority of in-flight probes. One epoch covers them all.
_EPOCH = 0

# venv directories whose ready marker this process has already discarded once
# (D212). The bound on the repair: one rebuild per venv per process, because for
# the cohort this whole mechanism exists for the rebuild is guaranteed to reproduce
# the same breakage, and re-downloading hundreds of MB on every page reload is
# worse than the error it is trying to avoid. See `is_installed`.
#
# Deliberately NOT cleared when the marker goes absent — the marker's absence is
# the *expected* state immediately after we unlink it, so clearing the bound there
# would mean the bound could never engage at all.
_REBUILD_ATTEMPTED: set[str] = set()

# venv directories whose bound has already been announced, so the warning is
# emitted once per venv per process instead of once per request. Kept separate from
# `_REBUILD_ATTEMPTED` because they answer different questions — "may I still
# repair this" vs "have I already said this out loud" — and folding the second into
# the first would make the log line depend on the repair policy.
_BOUND_LOGGED: set[str] = set()

# Guards all three of the above together: they are read and written as one
# decision, and (since the fix for the unmark race) so is the marker's existence.
_validated_lock = threading.Lock()

# The probe is `<venv>/bin/python -c ""` on the local filesystem: a working
# interpreter answers in well under a second, and a broken one fails immediately.
# Small on purpose — it is paid on the request path of the first PEP 723 run in a
# process, so a generous budget would turn a pathological interpreter (one that
# hangs rather than exits) into a page that looks hung. Same 5s, and the same
# reasoning, as `engine._PROBE_TIMEOUT_S`: cold start on a slow volume is why it
# is not 1s, not why it would be 60.
_VENV_PROBE_TIMEOUT_S = 5


def _backend_attr(name: str):
    """Read `name` off the live backend, or fail saying what broke.

    Deliberately NOT `getattr(backend, name, <default>)`. A default here is the
    worst kind of fallback in this module: an upstream rename would silently
    yield `None`, the loader would build the project's environment on a
    different interpreter than the one the backend runs code with, and every
    import in it would resolve against the wrong ABI. There is no safe guess, so
    there is no guess.
    """
    from fused_render.engine import get_backend

    backend = get_backend()
    try:
        return getattr(backend, name)
    except AttributeError:
        raise RuntimeError(
            f"this fused build's {type(backend).__name__} has no {name!r}, so the "
            "install loader cannot tell which interpreter project venvs are built "
            "on. Guessing would build an environment the run cannot use. Pin a "
            "fused version that provides it."
        ) from None


def _python_executable() -> str | None:
    """The base interpreter the backend builds venvs from (None = ours).

    Read off the live backend instance rather than restated, so a server
    constructed with a different `python_executable` cannot drift from the
    loader: this is the value handed to `uv sync --python`, and a venv built on
    another interpreter than the one the run uses is an ABI mismatch waiting to
    happen.
    """
    return _backend_attr("_python_executable")


def _running_version() -> tuple[int, int]:
    """This server's own `(major, minor)`. A seam so tests can pin it."""
    return sys.version_info[:2]


def _probe_python(path: str) -> bool:
    """Does `path` run, AND report `SCRIPT_PYTHON_VERSION`? One subprocess, both.

    Two facts from one spawn because they are one question: an interpreter we
    cannot start and an interpreter of the wrong version are equally unusable as a
    base, and asking separately would cost two spawns to learn less.

    Proven here rather than left to upstream. `python_identity` runs the
    interpreter itself to build the venv key and raises when it cannot — but that
    happens inside `venv_key_for`, i.e. on the /api/run pre-flight path, so an
    unusable resolution would surface as a failed *request* instead of a fact we
    established once, off the request path, and answered `False` to.
    """
    try:
        proc = subprocess.run(
            [path, "-c", "import sys; print('%d.%d' % sys.version_info[:2])"],
            capture_output=True, text=True,
            encoding="utf-8", errors="replace",
            # close_fds=False for posix_spawn instead of fork()+exec, the discipline
            # `venvs.py` documents at module level: this server has almost certainly
            # touched pyproj/rasterio, and a forked child runs PROJ's atfork handler,
            # which closes an inherited-but-invalid proj.db handle and SIGSEGVs before
            # exec. posix_spawn also needs a dir-qualified argv[0], which uv's output
            # and any sane override are; a bare name would fork despite the flag, and
            # the resulting -11 reads here as "not a usable interpreter" — wrong for
            # the right reason, and safe, since refusing is the conservative answer.
            timeout=_SCRIPT_PYTHON_TIMEOUT_S, close_fds=False,
        )
    except (OSError, subprocess.SubprocessError):
        # A spawn that never happened (no such file, not executable) or never
        # finished (timeout). Either way we have no evidence this is a usable
        # 3.12, and the whole point of the pin is not to guess.
        return False
    return proc.returncode == 0 and proc.stdout.strip() == SCRIPT_PYTHON_VERSION


def _resolve_script_python() -> tuple[str | None, bool]:
    """`(interpreter, ready)` — what script venvs are built from, or why not yet.

    `interpreter` is what the backend should be given: **None means "ours"**, the
    value the backend has always had, so `python_identity` produces the identical
    key it produces today. `ready` is False only when this machine has no usable
    3.12 yet and one has to be downloaded before anything can be keyed at all.

    The order is deliberate:

    1. **An explicit override**, probed. Same contract as
       `engine._APP_PYTHON_ENV`: an override that is not a usable 3.12 is a
       misconfiguration to refuse, not a reason to build on it.
    2. **Ourselves, when we are already 3.12** — and this is the common path, not a
       shortcut. Both packaged builds run 3.12 (the DMG's `python@3.12` and the
       AppImage's `uv python install 3.12`), and so does
       a `scripts/dev.sh` checkout since D214. Resolving a uv-MANAGED 3.12 for them
       instead would re-key every venv they own and download a second CPython to
       reach a version they already had: `uv python find --managed-python` only
       matches uv's own registry, and every bundled 3.12 is copied into the payload
       rather than registered there.
    3. **A uv-managed 3.12**, probed. This is the path that fixes the reported bug —
       a server on 3.14 built every script venv on cp314, so a script wanting
       tensorflow (no cp314 wheels) was an unresolvable dead end that no rebuild
       could repair. Managed only: no Homebrew, no system python, no PATH search,
       because the point is a known interpreter rather than whichever 3.12 a machine
       happens to have.
    4. **No uv at all -> ours, unpinned, and no project venv is possible.** A
       source checkout without uv cannot find or fetch a managed anything, so
       there is nothing to pin to. This still answers READY, and deliberately so:
       readiness is about the interpreter, and every script whose folder declares
       no `pyproject.toml` runs fine on ours (PY-17) — which is most of them.
       What such a machine cannot do any more is BUILD a project venv, because
       `uv sync` is the builder (D231). That is reported by the worker, in those
       words, at the point it is actually true; refusing here would take the
       PY-17 path down with it for a capability most runs never need.
    """
    override = os.environ.get(_SCRIPT_PYTHON_ENV)
    if override:
        return (override, True) if _probe_python(override) else (None, False)
    if _running_version() == _SCRIPT_PYTHON_VERSION_INFO:
        return None, True
    uv = uv_bin()
    if uv is None:
        return None, True
    try:
        proc = subprocess.run(
            # Every flag here is load-bearing.
            #
            # --no-project and --system both keep the answer about this MACHINE
            # rather than about the directory the server was started from.
            # `--managed-python` alone is NOT enough, and this was measured, not
            # guessed: run from a checkout whose own `.venv` is 3.12, uv answers
            # `.venv/bin/python3` — a venv counts as managed when its BASE
            # interpreter is. Building script venvs from another venv's python would
            # key them (via `python_identity`) to a per-worktree path that `dev.sh`
            # now deletes outright on a version mismatch, orphaning every script venv
            # on the machine. `--system` excludes virtual environments, which leaves
            # the genuinely managed interpreter.
            [uv, "python", "find", "--managed-python", "--no-project", "--system",
             SCRIPT_PYTHON_VERSION],
            capture_output=True, text=True,
            encoding="utf-8", errors="replace",
            timeout=_SCRIPT_PYTHON_TIMEOUT_S, close_fds=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None, False
    found = proc.stdout.strip()
    if proc.returncode != 0 or not found:
        # Nothing wrong — just nothing to build on yet. Reported, never raised:
        # `is_installed` asks this on the request path and needs a yes/no.
        return None, False
    return (found, True) if _probe_python(found) else (None, False)


def _script_python_resolution() -> tuple[str | None, bool]:
    """The resolution, measured at most once per process — **while it succeeds**.

    A READY answer is cached: it costs up to two spawns and `is_installed` consults
    it on every /api/run pre-flight, so it is measured once, exactly as the venv
    probe is. The fast path reads the cache unlocked, which is safe because a cached
    entry never changes; the lock stops two concurrent pre-flights both paying for
    the resolve (same shape, same reasoning, as `engine._app_interpreter_lock`).

    A NOT-READY answer is deliberately **not** cached, and that asymmetry is the
    whole mechanism by which the interpreter download takes effect. The download
    runs in a detached worker — a different PROCESS — so nothing in here can be
    notified when it lands. Remembering "there is no 3.12" would leave this server
    convinced of it for the rest of its life: the download would finish, and every
    later pre-flight would still route back to the bootstrap instead of installing
    the packages. Re-measuring costs two spawns per pre-flight, but only while the
    machine genuinely has no 3.12, which is a transient state by construction.
    (Same rule as the three-valued venv probe: an answer that says "I found nothing"
    is not evidence to memoize.)
    """
    global _script_python
    if _script_python is not _UNRESOLVED:
        return _script_python  # type: ignore[return-value]
    with _script_python_lock:
        if _script_python is not _UNRESOLVED:
            return _script_python  # type: ignore[return-value]
        resolution = _resolve_script_python()
        if resolution[1]:
            _script_python = resolution
        return resolution


def script_python() -> str | None:
    """The interpreter script venvs are built from; None means "ours"."""
    return _script_python_resolution()[0]


def script_python_ready() -> bool:
    """False iff a 3.12 has to be downloaded before any venv can be keyed."""
    return _script_python_resolution()[1]


def reset_script_python_cache() -> None:
    """Forget the resolution. For tests, and for after an interpreter download."""
    global _script_python
    with _script_python_lock:
        _script_python = _UNRESOLVED


def venv_key_for(project_dir: str) -> str:
    """The key `project_dir`'s environment reports and is stored under.

    Delegated to `projectenv` so there is exactly ONE derivation of it: this
    module names progress directories with it, `runtime.js` polls with it, and
    `venv_dir_for` turns it into a path. Two derivations of a cache key is how a
    loader ends up filling a directory no run ever reads.
    """
    from fused_render import projectenv

    return projectenv.venv_key_for(project_dir)


def venv_dir_for(project_dir: str) -> str:
    """Where `project_dir`'s environment lives — `projectenv`'s call, not ours.

    `<project_dir>/.venv` for a folder this app can write to; OUR home dir for
    one it cannot (a read-only in-package runner folder, an unwritable mount,
    `FUSED_RENDER_VENV_IN_TREE=0`). See `projectenv.venv_dir_for` for the exact
    predicate.
    """
    from fused_render import projectenv

    return projectenv.venv_dir_for(project_dir)


def venv_python_for(project_dir: str) -> str:
    """The interpreter inside `project_dir`'s environment.

    What `run_python` passes to the backend as `interpreter=` once
    `is_installed` says yes. This is the whole reason the venv's location is
    ours to decide rather than the backend's store: the backend is told which
    interpreter to run on, so it never has to find the directory itself,
    whether that directory sits in the project or under our own home dir.
    """
    return _venv_python(venv_dir_for(project_dir))


def venv_site_packages(python: str) -> str | None:
    """The `site-packages` of the venv that owns `python`, or None.

    `python` is deliberately NOT realpath'd: a venv interpreter is a symlink to
    the base interpreter, and resolving it would leave the venv behind. None
    when there is no `pyvenv.cfg` next to it (a system python fallback).
    """
    import glob

    venv = os.path.dirname(os.path.dirname(python))
    if not os.path.exists(os.path.join(venv, "pyvenv.cfg")):
        return None
    for cand in sorted(glob.glob(os.path.join(glob.escape(venv), "lib", "python3.*", "site-packages"))):
        if os.path.isdir(cand):
            return cand
    return None


def prefer_venv_site_packages(env: dict, python: str) -> dict:
    """Make `python`'s own venv packages win over the interpreter's stdlib dir.

    The bundled app's interpreter keeps the app's own packages in its stdlib
    directory (py2app layout), which precedes a venv's site-packages on
    `sys.path`; without this the bundle's versions shadow the runner's pins (the
    Pillow 13 / mflux `numbers._IntegralLike` failure). PYTHONPATH entries come
    first, so pointing it at the venv fixes the order. Harmless in a dev
    checkout, where that dir holds only stdlib. Mutates and returns `env`.
    """
    site = venv_site_packages(python)
    if site:
        env["PYTHONPATH"] = site
    return env


def _venv_python(venv_dir: str) -> str:
    """Where a venv keeps its own interpreter."""
    return _platform.venv_python(venv_dir)


def _venv_runs(venv_dir: str) -> bool | None:
    """Can this venv's own interpreter start at all? One subprocess, no imports.

    THREE answers, not two, because the caller destroys state on a False:

      True  — the probe completed and the interpreter exited 0.
      False — DEFINITE evidence there is no usable interpreter here: the probe
              completed with a non-zero exit, or the spawn failed on the exe
              itself (`FileNotFoundError`/`PermissionError`/`NotADirectoryError`).
      None  — INCONCLUSIVE: we could not complete the probe. A timeout, any
              other `OSError` — `EAGAIN` (cannot fork under load), `EMFILE` (the
              server is out of descriptors), `EINTR` — or a child KILLED BY A
              SIGNAL. None of those are facts about the venv, and the caller
              must not act on them.

    The two-valued version of this was a real hazard, not a hypothetical:
    `subprocess.TimeoutExpired` IS a `SubprocessError` and the budget is 5s, so a
    handful of concurrent `/api/run` calls on a loaded machine was enough to
    unlink the ready marker of a perfectly healthy venv and charge the user a full
    uv re-download for it. `engine._probe` is the precedent — it reports a failed
    probe and destroys nothing.

    `-c ""` deliberately: the question is not "are the requirements importable"
    (that is upstream's job and would cost a real import) but the far more basic
    "does this interpreter reach the point of executing a program". A venv whose
    `home`/base prefix no longer exists dies before that — in the DMG case with
    `ModuleNotFoundError: No module named 'encodings'` or a bare fatal error — so
    the emptiest possible program is a complete test of the property that broke.

    Run with `PYTHONHOME`/`PYTHONPATH`/`VIRTUAL_ENV`/`PYTHONSTARTUP` scrubbed,
    borrowed from `engine._child_env()` rather than restated here: that is derived
    from `python_compute._STRIPPED_ENV_VARS` when fused is importable, so the probe
    cannot drift from the environment the child actually gets. Running it with OUR
    env is the whole reason the bug was invisible — inside the .app, PYTHONHOME is
    set and makes a broken venv look fine (build_dmg.sh's smokes made the same
    mistake, which is why one of them now strips the env too).
    """
    exe = _venv_python(venv_dir)
    try:
        from fused_render.engine import _child_env

        proc = subprocess.run(
            [exe, "-c", ""],
            capture_output=True, text=True,
            encoding="utf-8", errors="replace",
            timeout=_VENV_PROBE_TIMEOUT_S, env=_child_env(),
            # close_fds=False for posix_spawn instead of fork()+exec — the same
            # discipline `_probe_python` above already follows, and the site
            # D277 flagged as still missing it. This probe runs in the SERVER
            # process, which has PROJ resident (`fused`/geopandas pull it in),
            # and fork() runs PROJ's pthread_atfork child handler: it
            # `sqlite3_close()`s a handle that is no longer valid and the child
            # takes SIGSEGV at ~1ms, before exec. `exe` is absolute, which
            # posix_spawn also requires; a bare name would fork despite the flag.
            close_fds=False,
        )
    except (FileNotFoundError, PermissionError, NotADirectoryError) as e:
        # About the PATH we asked to execute, so evidence about the venv. Listed
        # before the generic OSError below, which they are all subclasses of.
        logger.warning("script venv %s cannot run its own python: %s", venv_dir, e)
        return False
    except (OSError, subprocess.SubprocessError) as e:
        # Deliberately distinct wording from every "cannot run its own python"
        # message above: an operator reading the log has to be able to tell "the
        # venv is broken" (state was destroyed, a rebuild is coming) apart from
        # "we never got an answer" (nothing was touched).
        logger.warning(
            "could not complete the readiness probe of script venv %s (%s: %s) — "
            "leaving it alone; the run will surface any real failure itself",
            venv_dir, type(e).__name__, e,
        )
        return None
    if proc.returncode < 0:
        # Killed by a signal, so the interpreter never reached the point of
        # answering — the same "no verdict" as a timeout, and it MUST NOT be
        # read as one. This is the half of D277 that `close_fds=False` above
        # does not cover: the flag removes the crash we know about (PROJ's
        # atfork handler, -11), and this makes any OTHER signal — an OOM
        # SIGKILL, a stray SIGTERM during shutdown, a code-signing kill after a
        # macOS update — cost one wasted subprocess instead of a deleted ready
        # marker and a multi-GB re-download of a venv that was fine.
        logger.warning(
            "the readiness probe of script venv %s was killed by signal %s — "
            "leaving it alone; the run will surface any real failure itself",
            venv_dir, -proc.returncode,
        )
        return None
    if proc.returncode != 0:
        logger.warning(
            "script venv %s cannot run its own python (exit %s): %s",
            venv_dir, proc.returncode, (proc.stderr or proc.stdout or "").strip(),
        )
        return False
    return True


def _marker_stamp(marker: str) -> tuple[int, int] | None:
    """Which ready marker this is — `(st_ino, st_mtime_ns)` — or None if absent.

    The marker's IDENTITY, because its existence is not enough: the install worker is
    a different PROCESS, and inside one probe window it can un-mark a venv, rebuild
    it and write a fresh marker. `os.path.exists` reads True before and after that
    and so cannot see it, while inode + nanosecond mtime changes on any rewrite,
    replace or recreate. Named to match openfused's `_marker_stamp`, which closes the
    same hole on its side, so the two read alike.

    None (absent) is a value like any other here: comparing a captured None against a
    later stamp correctly reports "a marker appeared", and vice versa.
    """
    try:
        st = os.stat(marker)
    except OSError:
        return None
    return (st.st_ino, st.st_mtime_ns)


def _generation_of(venv_dir: str) -> tuple[int, int]:
    """Which generation of `venv_dir` the cache may currently describe.

    The pair, never either half alone: `_GENERATION` ends one directory's generation
    (a discard), `_EPOCH` ends all of them at once (a reset). Caller holds
    `_validated_lock`.
    """
    return (_EPOCH, _GENERATION.get(venv_dir, 0))


def _discard_verdict(venv_dir: str) -> None:
    """Forget `venv_dir`'s cached verdict and END the generation it described.

    The ONLY way an entry may leave `_VALIDATED`, so that "the verdict is gone" and
    "the generation moved" can never disagree — a bare `pop` elsewhere would silently
    re-open the window `_GENERATION` exists to close. The caller must already hold
    `_validated_lock`: both dicts are one piece of state.
    """
    _VALIDATED.pop(venv_dir, None)
    _GENERATION[venv_dir] = _GENERATION.get(venv_dir, 0) + 1


def _venv_is_usable(venv_dir: str) -> bool | None:
    """`_venv_runs`, memoized per venv directory **per process**.

    The ceiling this guarantees: at most ONE probe per venv per server process,
    and NEVER one per request. `/api/run`'s pre-flight calls `is_installed` on
    every run of every PEP 723 script, so an unmemoized probe would put a
    subprocess spawn on the request path of the app's hottest execution path —
    which is precisely the cost the install loader exists to remove.

    Double-checked locking: read the cache under the lock, probe OUTSIDE it, then
    re-acquire to store. The lock is module-global, so holding it across the probe
    (as this first did, copying `engine._app_interpreter_lock`'s shape) serialized
    the first probes of completely UNRELATED venvs — and with a 5s budget, one venv
    whose directory sits on a wedged network mount then blocked every
    `is_installed` in the process for up to five seconds, cached hits for healthy
    venvs included. Clicking through eight PEP 723 pages is eight first-probes, and
    the tail is what hurts, not the ~15-30ms each.

    The cost of the looser lock is that two threads racing on the SAME venv can
    both probe. That is accepted deliberately: the probe is a read-only `-c ""`
    with no side effects, so a duplicate costs one extra spawn in a rare race —
    a much better trade than a global stall. If the other thread stored a verdict
    while we were probing, theirs wins and ours is discarded, so every caller in
    the race still sees ONE answer.

    Probing outside the lock also means the venv can be DESTROYED mid-probe, so the
    generation is read before the probe and re-checked after (`_generation_of`), and
    the invariant is absolute: **a verdict is only ever cached against the generation
    it judged.** If it moved, this returns its own measurement to its own caller and
    stores nothing — no window in which the cache describes a venv that is gone, and
    nothing for `_REBUILD_ATTEMPTED` to have to absorb.

    Negative verdicts are cached too — and `is_installed` drops the entry whenever
    the marker is absent, which is what stops a cached "no" from outliving the
    venv it judged. See the comment there.

    An INCONCLUSIVE probe (`None`) is deliberately not cached: it says nothing
    about the venv, so there is nothing to remember, and caching it would turn one
    unlucky fork under load into a permanently unvalidated venv. `_VALIDATED` maps
    to real booleans only, which is also why `.get()` returning None can safely
    mean "not probed yet".
    """
    with _validated_lock:
        cached = _VALIDATED.get(venv_dir)
        generation = _generation_of(venv_dir)
    if cached is not None:
        return cached
    verdict = _venv_runs(venv_dir)
    if verdict is None:
        return None  # inconclusive: nothing to store, nothing to agree about
    with _validated_lock:
        if _generation_of(venv_dir) != generation:
            # The venv we judged was discarded while we were judging it, so this
            # verdict describes a directory that is gone. Return it to OUR caller —
            # it is what we genuinely measured, and answering it is strictly better
            # than a second probe on the request path — but store nothing, so the
            # next call re-probes the venv that now stands here. No attempt to
            # decide which verdict is "fresher": there is no evidence either way,
            # and the cheap, always-correct move is to cache neither.
            return verdict
        # Same generation, so whatever landed while we probed describes the same
        # venv and either answer is right. `setdefault` makes "store only if still
        # absent, and tell me which won" one atomic step, so every caller in the
        # race returns the SAME verdict rather than each its own.
        return _VALIDATED.setdefault(venv_dir, verdict)


def reset_venv_validation_cache() -> None:
    """Forget every venv verdict AND every rebuild attempt, so the next
    `is_installed` re-probes and is willing to repair again.

    A test seam (mirroring `engine.reset_app_interpreter_cache`). Nothing in the
    server needs it: the verdict cache self-invalidates through the marker, and the
    rebuild bound is meant to last exactly as long as the process. All three sets
    are cleared together on purpose — resetting only the verdicts would leave a
    bound that silently suppresses the repair the re-probe just asked for, and
    leaving `_BOUND_LOGGED` behind would silence the announcement of a bound that
    can now engage again.

    Bumps `_EPOCH` rather than only emptying the dicts, so every generation actually
    ENDS — including those of venvs that have no `_VALIDATED` entry yet, which is
    every probe currently in flight on its FIRST look at a venv. A bare clear would
    be undone by exactly the calls it means to invalidate: such a probe measured the
    pre-reset world, would find its key absent afterwards, and would insert that
    pre-reset verdict. With the epoch moved, `_GENERATION` can be emptied too — the
    epoch already invalidates everything it held.
    """
    global _EPOCH

    with _validated_lock:
        _EPOCH += 1
        _VALIDATED.clear()
        _GENERATION.clear()
        _REBUILD_ATTEMPTED.clear()
        _BOUND_LOGGED.clear()
    # A venv rebuilt or extended (`uv sync`, a `.pth`) is something an
    # interpreter started before the change cannot see: drop the spares.
    from . import warm_run

    warm_run.discard_all("venv validation cache reset")


def is_installed(project_dir: str) -> bool:
    """True iff `project_dir`'s venv exists, matches its declaration AND can run.

    The ready marker is the INDEX of installed venvs — the only thing consulted to
    find one, and its absence is final — but since D212 it is treated as a *claim*
    that gets verified once per process rather than as proof. The macOS DMG is why:
    its bundled interpreter could not self-locate without PYTHONHOME, which
    `python_compute` strips from every child, so a venv built from it recorded a
    base prefix that does not exist on the user's machine and every child of that
    venv died. And the venv cache key is the project folder's path — a constant
    across app upgrades — so upgrading the app did not change
    the key, nothing ever revalidated, and the breakage was permanent with no
    repair action anywhere in the UI. `Contents/lib -> Resources/lib`
    (`scripts/build_dmg.sh`) stops NEW venvs from being built that way; this stops
    an EXISTING bad one from being trusted forever.

    Two guarantees bound what that costs when it is wrong, both pinned by tests:
    the probe is three-valued, so an INCONCLUSIVE result (`_venv_runs` -> None:
    a timeout, a fork that failed under load) answers True and touches nothing;
    and the repair is attempted at most ONCE per venv per process, so a venv that
    cannot be fixed by rebuilding stops asking to be rebuilt. Both are contracts,
    not defensive padding — see the comments at each branch below.

    And ONE rule covers every branch that acts on a verdict: **a verdict may only be
    acted on while the generation it judged is still current, and a "ready" answer
    requires the marker to still be there at the moment we answer.** The probe is a
    subprocess, so between stamping the marker and answering, the install worker (a
    different PROCESS) can un-mark this venv, rebuild it, and re-mark it — none of
    which touches `_GENERATION`/`_EPOCH`, because those only know what THIS process
    did. That asymmetry is why both mechanisms exist: the counters keep the cache
    honest about our own discards, and the marker stamp keeps us honest about
    everyone else's. So the stamp is captured before the probe and re-checked, by
    IDENTITY not existence, before either answer that depends on it.
    """
    if not project_dir:
        return True  # nothing to install; the interpreter path handles it
    if not script_python_ready():
        # No 3.12 on this machine yet (D214), so there is no venv DIRECTORY to name:
        # the key folds in the base interpreter, and any directory computed in this
        # state belongs to a venv nobody will build. Answered here, ahead of
        # everything below, because every one of those steps would be acting on a
        # venv that does not exist — probing its interpreter, unlinking its marker,
        # or spending the one-rebuild-per-process budget (D212) on it. The install
        # this False triggers acquires the interpreter first; see `start`.
        return False
    venv_dir = venv_dir_for(project_dir)
    from fused_render import projectenv

    if not projectenv.sidecar_matches(venv_dir, project_dir):
        # The declaration moved since this venv was built (or the venv cannot
        # vouch for itself at all, which is the same answer). Checked BEFORE the
        # marker and before the probe, and deliberately not folded into the D212
        # machinery below: this is not corruption, it is a normal edit, so it
        # must not spend the one-rebuild-per-process budget and must not be
        # bounded by it — a user editing `pyproject.toml` twice has to get two
        # rebuilds. The verdict is dropped because the directory `uv sync` is
        # about to rewrite is a different venv from the one that was judged.
        #
        # A digest, never an mtime: see projectenv's module docstring — core
        # templates are re-staged with `copy2` on every release, which would make
        # an mtime rule resync byte-identical dependencies at every upgrade.
        #
        # The marker is NOT unlinked here. Unlike upstream's builder, our worker
        # does not short-circuit on it — `uv sync` reconciles the environment
        # whatever is in the directory — so there is no loop to break.
        with _validated_lock:
            _discard_verdict(venv_dir)
        return False
    marker = os.path.join(venv_dir, READY_MARKER)
    stamp = _marker_stamp(marker)
    if stamp is None:
        # No marker at all, so there is no claim to validate — and this is the common
        # case by count (every first open of a PEP 723 script), which stays a single
        # stat rather than a spawn. Also a place a cached verdict is dropped: a
        # marker that is absent now means the directory is being (or is about to be)
        # rebuilt, and the rebuild must not inherit the failed verdict of what stood
        # there before. Without this, deleting the marker below would trade a permanently
        # bad venv for a permanently negative answer — the loader would install
        # successfully and `is_installed` would still say no, forever.
        with _validated_lock:
            _discard_verdict(venv_dir)
        return False
    verdict = _venv_is_usable(venv_dir)
    if verdict is None:
        # The probe could not be completed (a timeout, a fork that failed under
        # load). That is a fact about this server at this instant, not about the
        # venv, so the marker's claim stands unexamined and the answer is yes: the
        # run proceeds and surfaces whatever really happens, exactly as it did
        # before any of this validation existed. Destroying a multi-hundred-MB venv
        # requires evidence, and "I could not look" is not evidence.
        #
        # No stamp re-check on this path: it neither answers FROM a verdict nor acts
        # on one. It says "I learned nothing", and that is true whatever the marker
        # has done in the meantime.
        return True
    # Both remaining answers act on the verdict — one says "ready", the other spends
    # the repair budget and may unlink — so both are gated on the marker still being
    # the SAME one that was judged. Shared, not duplicated per branch: the rule is
    # one rule (see this function's docstring), and two copies of it would be two
    # places to get the identity comparison subtly different.
    #
    # A definite failure means the repair is allowed exactly ONCE per venv dir per
    # process. Beyond that, the download is known-futile: for the cohort D212 exists
    # for (a pre-symlink `.app`) the rebuild reproduces the identical breakage,
    # because the property that failed is the bundled interpreter's own base prefix
    # and the venv key folds in only that interpreter's path and version — both
    # constants inside the bundle. `runtime.js` bounds the retry WITHIN one
    # `runPython` call, but nothing bounded it across calls, so every page reload,
    # every `watchPath` auto-reload and every param change would pay another full
    # download. Before this validation existed that cohort got one instant permanent
    # error; an unbounded rebuild would be strictly worse than the bug.
    #
    # So the second and later failures leave the marker in place and report
    # installed: the script runs and the user sees the interpreter's own stderr,
    # which is the truthful outcome. Per PROCESS, deliberately — a user who installs
    # a fixed DMG gets a fresh server, hence an empty set, hence one rebuild that
    # actually works.
    with _validated_lock:
        # Re-stamp the marker HERE, inside the critical section, before anything is
        # answered or spent. "stamp the marker -> probe -> decide -> unlink" is not
        # atomic, in two independent ways:
        #
        #   * ANOTHER THREAD of this server. The endpoints are sync `def` running in
        #     FastAPI's threadpool, so two pre-flights for one script interleave: A
        #     stamps, probes, records the attempt and unlinks, while B — which
        #     stamped BEFORE A's unlink — arrives here AFTER A's add. Ungated, B
        #     reads `already_tried`, announces a rebuild that has not happened (A's
        #     has not even been requested yet) and returns True, running a venv known
        #     to be broken instead of joining the install A just asked for.
        #   * ANOTHER PROCESS. The install worker can un-mark this venv and start
        #     rebuilding (so a True verdict must NOT be answered — /api/run would
        #     execute against a directory being rebuilt underneath it), or finish a
        #     rebuild and write a FRESH marker (so a False verdict must NOT be acted
        #     on — the first-failure branch would unlink the marker of a just-rebuilt,
        #     possibly healthy venv and force another multi-hundred-MB download).
        #
        # Compared by IDENTITY, `(st_ino, st_mtime_ns)`, not by existence: the
        # un-mark-and-re-mark case leaves a marker present the whole time this side
        # can observe, so a boolean `exists()` sees nothing at all. This is what
        # `_marker_stamp` is for, and openfused's copy carries the same name so the
        # two read alike.
        #
        # Either way the conclusion is the same, which is why one branch serves both:
        # this verdict is about a venv that is no longer the one on disk, so drop it
        # and answer not-installed. The caller reports `needs_install` and joins the
        # install already in flight (`start()` joins rather than duplicating). The
        # bound question, likewise, only makes sense against the marker it was asked
        # about — "did the rebuild of THIS marked venv already fail".
        #
        # A stat under the lock is a deliberate, bounded cost: it is the same syscall
        # this function already makes unguarded on entry, so if that one returned, the
        # filesystem was answering microseconds ago. Not a cross-process lock, for the
        # reasons above — this module's only mutual exclusion is `threading.Lock`, and
        # a file lock would need a stale-lock policy of its own.
        if _marker_stamp(marker) != stamp:
            _discard_verdict(venv_dir)  # that generation is over
            return False
        if verdict is True:
            return True
        already_tried = venv_dir in _REBUILD_ATTEMPTED
        _REBUILD_ATTEMPTED.add(venv_dir)
        if already_tried:
            # Warn on the TRANSITION only. Past this point `is_installed` answers
            # from the cached verdict on every call — every page reload, every
            # `watchPath` auto-reload, every param change — so warning each time
            # would repeat this multi-line message forever and bury the one
            # occurrence that matters in the log of exactly the incident it exists
            # to diagnose. Demoted to debug afterwards rather than dropped: the
            # state is still abnormal, and a debug run should still show it.
            first_bound_hit = venv_dir not in _BOUND_LOGGED
            _BOUND_LOGGED.add(venv_dir)
        else:
            first_bound_hit = False
            # See the marker-absent branch above: the verdict must not outlive the
            # generation it judged. Kept on the already-tried path, so repeated
            # calls answer from the cache instead of spawning a probe apiece.
            _discard_verdict(venv_dir)
    if already_tried:
        (logger.warning if first_bound_hit else logger.debug)(
            "script venv %s still cannot run its own python after a rebuild, so "
            "the ready marker is being LEFT in place: rebuilding it again cannot "
            "help (the interpreter it was built from is the problem). The script "
            "will run and report the interpreter's own error.", venv_dir,
        )
        return True
    # The marker MUST go before we answer False, and this is not tidying up.
    # The marker is what "installed" means, and a definite corruption verdict has
    # to be recorded on disk rather than only in this process's memory: otherwise
    # a restarted server (empty `_VALIDATED`, empty `_REBUILD_ATTEMPTED`) would
    # find a marked venv, probe it, and pay the same rebuild again. It is also
    # what makes the repair a REAL one: the worker treats an unmarked directory
    # as half-built and removes it before syncing, so the broken interpreter is
    # actually replaced rather than reconciled in place.
    #
    # (The cached verdict was dropped just above, for the same reason the
    # marker-absent branch drops it: deleting the marker ends this venv's
    # generation, and the directory that appears under the same key next is a
    # different venv that has to be judged on its own.)
    try:
        os.unlink(marker)
        logger.warning(
            "discarded the ready marker of script venv %s: its interpreter does "
            "not run, so the venv will be rebuilt on the next install", venv_dir,
        )
    except OSError as e:
        # Only worth saying out loud. A marker we cannot delete (read-only volume,
        # a race with the rebuild that already removed it) leaves the caller's
        # answer correct — this venv is not usable — and the next call re-reads
        # the filesystem, so nothing here is latched.
        logger.warning("could not remove the ready marker of %s: %s", venv_dir, e)
    return False


# How long a recorded failure answers for the next attempt (D1824). With the old
# install still serving, an hour: long enough not to pay a failing `uv sync` on
# every model load, short enough that a network failure heals the same day.
# With nothing to fall back on, only a "no wheel for this Mac" verdict is
# reused, and briefly: it cannot change until the declaration does.
_KEPT_RETRY_S = 3600
_NO_WHEEL_RETRY_S = 600


def last_failure(project_dir: str) -> dict | None:
    """The last failed sync, if it was for what this folder declares today.

    None after a success, and as soon as `pyproject.toml` or `uv.lock` moves: an
    app update that ships a corrected lock must be tried at once.
    """
    from fused_render import _env_install_worker as worker

    if not script_python_ready():
        return None
    record = _failure_on_file(project_dir)
    if record is None or record["age"] < 0 or record.get("wanted") != worker.wanted_digest(project_dir):
        return None
    return record


def _failure_on_file(project_dir: str) -> dict | None:
    """The last failed sync of this folder, whatever it was asked for."""
    from fused_render import _env_install_worker as worker

    path = os.path.join(progress_dir(venv_key_for(project_dir)), worker._FAILURE_NAME)
    try:
        with open(path, encoding="utf-8") as f:
            record = json.load(f)
        return {**record, "age": time.time() - float(record["ts"])}
    except (OSError, ValueError, KeyError, TypeError):
        return None


def kept_python(project_dir: str, *, any_age: bool = False) -> str | None:
    """The interpreter of an install whose UPDATE failed, or None (D1824).

    `is_installed` stays False for it: it does not match its declaration. This is
    the separate, narrower question "may the app run on it anyway", and only a
    folder that ships inside the app may ask. There nobody at the machine can
    fix the declaration. In a user's own folder the failed install IS the answer
    to the edit they just made, and running old packages would hide it.

    Yes only when all of this holds: the failed sync proved it changed nothing
    and nothing has started changing it since; the venv finished once and its
    interpreter still runs; and every distribution declared today is there, at
    whatever version. A missing one would be an ImportError in place of the real
    reason.

    `any_age` is for a caller that will not retry now whatever the clock says:
    the retry has just failed (a permanent verdict is answered from its record,
    which stays as old as the day it was reached), or a worker is running from
    this very install.
    """
    from fused_render import _env_install_worker as worker, projectenv

    failure = last_failure(project_dir)
    if failure is None or not failure.get("kept") or (failure["age"] > _KEPT_RETRY_S and not any_age):
        return None
    venv_dir = venv_dir_for(project_dir)
    if os.path.exists(os.path.join(venv_dir, worker._SYNCING_NAME)):
        return None
    if not os.path.exists(os.path.join(venv_dir, READY_MARKER)):
        return None
    site = worker.site_packages(venv_dir)
    if site is None:
        return None
    from importlib import metadata

    have = {projectenv._normalize_dist(d.metadata["Name"] or "")
            for d in metadata.distributions(path=[site])}
    wants = {projectenv._normalize_dist(re.split(r"[\s\[<>=!~;@(]", r.strip(), maxsplit=1)[0])
             for r in projectenv.applicable_dependencies_of(project_dir)}
    # None is a probe that timed out on a busy machine: `is_installed` runs that too.
    if not wants <= have or _venv_runs(venv_dir) is False:
        return None
    return _venv_python(venv_dir)


def recent_refusal(project_dir: str) -> str | None:
    """The error of a sync that just failed for want of a wheel, or None.

    For a caller about to retry on its own: nothing about this machine or the
    declaration has changed, so the same `uv sync` can only fail again.
    """
    failure = last_failure(project_dir)
    if failure and failure.get("no_wheel") and failure["age"] <= _NO_WHEEL_RETRY_S:
        return str(failure.get("error") or "") or None
    return None


def valid_key(key) -> bool:
    """Is `key` shaped like a venv key this module could have produced?

    Every real key is `venv_key`'s output: 16 lowercase hex characters, matched
    end to end (`fullmatch`, see `_KEY_RE`). Anything
    else is rejected before it can reach the filesystem, because `key` arrives
    straight off the wire (`/api/env/progress?key=`, `/api/env/cancel`) and
    `progress_dir` joins it onto a path.

    `_require_fused` is NOT a containment boundary here — its own comment says it
    "only blocks blind cross-origin POSTs", and every HTML page this app renders
    is same-origin while rendering arbitrary local HTML is the whole product. So
    `../../../..` in a key would otherwise read any `progress.json` on the disk,
    and — much worse — `/api/env/cancel` would take the `pid` out of that
    attacker-chosen file and hand it to `_kill`, which escalates to `os.killpg`
    for a group leader. Validated here rather than at each endpoint so a future
    caller cannot skip it.
    """
    return isinstance(key, str) and _KEY_RE.fullmatch(key) is not None


def progress_dir(key: str) -> str:
    """Where a given install's `progress.json` and worker log live.

    Under the shell's home dir (so FUSED_RENDER_HOME redirects it for tests and
    per-branch state nests correctly), NOT inside the venv dir — a failed
    install deletes the venv dir, and the error is the one thing that must
    survive that.

    Raises ValueError for a key that is not `valid_key`: this is the function
    that turns a key into a path, so it is the right place to refuse.
    """
    if not valid_key(key):
        raise ValueError(
            f"not a valid install key: {key!r} (expected 16 lowercase hex characters)"
        )
    from fused_render.shell.storage import home_dir

    return os.path.join(home_dir(), "cache", "_env_install", key)


def _progress_path(key: str) -> str:
    return os.path.join(progress_dir(key), "progress.json")


def _claim_path(key: str) -> str:
    return os.path.join(progress_dir(key), "claim")


def _claim_within_grace(claim: str) -> bool:
    """Is `claim` young enough to still count as a live install?

    The ONE definition of "a claim that still counts", read by both `progress()`
    (which reports such a claim as in flight) and `_claim_is_stale` (which refuses
    to take it over). Two independent age rules for one fact would drift, and the
    drift would be invisible: they would disagree only inside a window measured in
    milliseconds.

    A claim that cannot be stat'd (already taken over, or gone) is not within
    grace — there is nothing to be behind it.
    """
    try:
        age = time.time() - os.path.getmtime(claim)
    except OSError:
        return False
    return age <= _CLAIM_GRACE_S


def _write(key: str, record: dict) -> None:
    """Atomically replace `progress.json` — a poll must never read a half-write.

    The temp name carries pid+thread id. A single shared `progress.json.tmp` is
    not merely untidy: two concurrent writers race, the first `os.replace`
    consumes the tmp file the second had just created, and the second dies with
    `FileNotFoundError` — a 500 out of /api/env/install. That is reachable, since
    the endpoints run in FastAPI's threadpool and the worker writes to the same
    file from another process. Unique temp + `os.replace` keeps the swap atomic
    without the shared name.
    """
    os.makedirs(progress_dir(key), exist_ok=True)
    path = _progress_path(key)
    tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(record, f)
    os.replace(tmp, path)


def _write_if_absent(key: str, record: dict) -> dict | None:
    """Create `progress.json` with `record`, or None if one already exists.

    The parent's `spawn` record exists ONLY to fill the gap before the worker's
    first write lands, so it must never be able to displace a record the worker
    already wrote — and `_spawn` returns the moment `Popen` does, with the worker
    already running. A resolver that fails on its first import genuinely can write
    its `done` record first; replacing that with `done: False` plus an
    already-exited pid makes `_recorded_progress` synthesise "the installer exited
    unexpectedly" for an install that had already reported its real outcome, and
    runtime.js turns that into a hard failure. Asserting the parent wins the race
    is what produced D180, so the ordering is guaranteed here instead.

    `O_CREAT|O_EXCL` is the guarantee: the OS makes the create-or-fail atomic, so
    the worker (which writes through `_write`'s replace, and therefore always
    overwrites) is the unconditional winner and the parent only ever fills an
    actual absence. That is also why the record must be written straight into
    `progress.json` rather than temp-then-replace — `os.replace` cannot refuse.
    The payload is one small `os.write`, and a reader that catches a torn read
    degrades to "no record yet", which for a claimed key is already reported as
    in flight (`progress()`).

    Whoever wins the claim clears any previous attempt's record first (see
    `start`), so an absence here really does mean "this install has said nothing
    yet" and not "the last attempt's failure is still lying around".
    """
    os.makedirs(progress_dir(key), exist_ok=True)
    try:
        fd = os.open(_progress_path(key), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        return None
    try:
        os.write(fd, json.dumps(record).encode())
    finally:
        os.close(fd)
    return record


def _pid_alive(pid: int) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    # Reap it first if WE spawned it. `start_new_session=True` does not reparent
    # the worker — it stays our child until someone waits on it — and a ZOMBIE
    # answers `os.kill(pid, 0)` successfully. So a worker that died before writing
    # `done` (a bad import, a kill) would read as "still running" forever, and
    # `progress()` would never reap it into an error: the page polls a corpse and
    # any bounded waiter waits out its entire timeout. Nothing else waits on a
    # worker pid — `_spawn` discards the Popen — so reaping ours is safe, and it
    # is what makes "the installer exited unexpectedly" detectable at all.
    #
    # Gated on `_SPAWNED` rather than on `ChildProcessError`, which only tells us
    # the pid is not a child of ours AFTER the reap has already happened. `pid`
    # comes out of `progress.json`, a not-`done` record survives a server crash
    # mid-install, and that pid can since have been recycled onto a child of the
    # CURRENT server — a template tile daemon, a pyramid build
    # worker. Reaping one of those makes its owner's `poll()`/`wait()` fail with
    # ECHILD, which subprocess reports as **exit status 0**: a crashed or
    # still-needed child read as "finished successfully", and every one of those
    # owners branches on that status.
    # Windows has no WNOHANG (nor waitpid reaping): fall through to probe_pid.
    if pid in _SPAWNED and hasattr(os, "WNOHANG"):
        try:
            reaped, status = os.waitpid(pid, os.WNOHANG)
            if reaped == pid:
                _SPAWNED.discard(pid)  # reaped: the pid is now free to be reused
                _remember_ending(pid, status)
                return False
        except ChildProcessError:
            _SPAWNED.discard(pid)  # already reaped elsewhere; never reap it again
        except OSError:
            pass
    try:
        _platform.probe_pid(pid)
    except ProcessLookupError:
        return False
    except OSError:
        return True  # EPERM: someone else's live process
    return True


def _kill(pid: int) -> bool:
    """Stop the installer at `pid`, and the uv/pip child it is waiting on.

    Signalling only the worker would leave the actual download running, so the
    whole process GROUP is signalled — but ONLY when `pid` is its own group
    leader, which a `start_new_session` worker always is. That guard is not
    defensive decoration: the pid comes out of a file, and a stale or recycled
    one that happened to live in the SERVER's group would make `killpg` shut the
    server down. (It did exactly that to a pytest session, which is how the
    guard got here.) Anything not a group leader gets a plain single-pid kill.
    """
    return _platform.kill_tree(pid, signal.SIGTERM)


def _read_record(key: str) -> dict | None:
    """The install's `progress.json` as written, or None if unreadable.

    No liveness interpretation — that is `progress()`'s job, and separating the
    two is what lets it re-read after reaping without recursing.
    """
    try:
        with open(_progress_path(key), encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, json.JSONDecodeError):
        return None
    return data if isinstance(data, dict) else None


def _recorded_progress(key: str) -> dict | None:
    """The install's state **as far as `progress.json` knows**, or None.

    Everything `progress()` used to be. Split out because `progress()` now also
    reports a claim with no record as in flight, and `_claim_is_stale` must NOT see
    that: it decides whether to take a claim over, so a claim-derived "in flight"
    would make the claim its own alibi and nothing would ever be stealable — one
    crash would wedge the key forever, the exact failure `_claim_is_stale` exists
    to prevent. This is the record-only view, so the two cannot become circular.

    A record that is not `done` but whose pid is gone is a crash, and is
    reported as finished-with-an-error — the same liveness check
    `templates/docs/docs.py` does, and for the same reason: otherwise the page
    polls a dead installer forever.

    An invalid key reads as "never started" rather than raising: no such install
    can exist, and the endpoint rejects the shape separately.
    """
    if not valid_key(key):
        return None
    data = _read_record(key)
    if data is None:
        return None
    if not data.get("done") and not _pid_alive(data.get("pid", -1)):
        # Re-read before calling it a crash. A finished worker writes its final
        # record and THEN exits, so "the record I read says not-done" and "the
        # pid is gone" is also what SUCCESS looks like through a stale read —
        # and the read above is stale by construction, since `_pid_alive` waits
        # on the pid and so returns only after the worker is already gone. The
        # window is small but the consequence is not: runtime.js turns an error
        # record into a hard install failure, so a spurious one aborts an
        # install whose venv is sitting there complete.
        fresh = _read_record(key)
        if fresh is not None and fresh.get("done"):
            return fresh
        data["done"] = True
        data["error"] = data.get("error") or _crash_diagnosis(key, data)
    return data


def _remember_ending(pid: int, status: int) -> None:
    """Keep the `waitpid` status of a worker we just reaped. See `_ENDINGS`.

    Locked, because the eviction is a READ-THEN-WRITE and the callers are
    concurrent: `/api/env/progress` and `/api/env/cancel` are sync `def`, so
    FastAPI runs them in a threadpool (the same fact `_claim` is built on), and
    two of them can reap two different workers at once. Each dict operation is
    atomic on its own; `next(iter(...))` followed by `pop(...)` is not — the
    second thread pops a key the first already took and gets a `KeyError`, or
    reads an iterator whose dict changed size and gets a `RuntimeError`. Either
    one escapes `_pid_alive` into a 500 on a poll, which would make a diagnosis
    aid the thing that breaks the page it was written for.

    The read side stays unlocked deliberately: `_ENDINGS.get` is one atomic
    lookup, and a miss is already a supported answer (`_how_it_ended` returns ""
    and the message falls back to its older wording).
    """
    with _ENDINGS_LOCK:
        _ENDINGS[pid] = status
        while len(_ENDINGS) > _ENDINGS_KEPT:
            _ENDINGS.pop(next(iter(_ENDINGS)))


def _signal_name(number: int) -> str:
    """`SIGKILL` for 9 — or "" for a number this platform has no name for, which
    the caller says differently rather than printing "signal 9 (signal 9)"."""
    try:
        return signal.Signals(number).name
    except ValueError:
        return ""


def _how_it_ended(pid: object) -> str:
    """How the worker at `pid` died, in a clause — or "" if we never reaped it.

    Only ever reached for a worker THIS process spawned (`_ENDINGS` is written
    by the one `waitpid` in `_pid_alive`, which is gated on `_SPAWNED`), so the
    status is about the installer and not about a recycled pid.
    """
    if not isinstance(pid, int):
        return ""
    status = _ENDINGS.get(pid)
    if status is None:
        return ""
    if os.WIFSIGNALED(status):
        number = os.WTERMSIG(status)
        name = _signal_name(number)
        return _KILLED_BY.get(name) or (
            f"it was killed by {name} (signal {number})" if name
            else f"it was killed by signal {number}")
    if os.WIFEXITED(status):
        return f"it exited with status {os.WEXITSTATUS(status)} without finishing"
    return ""


#: What each way of being killed actually MEANS for an installer. The signal is
#: the fact; these are the readings worth acting on, and they replace the list of
#: four guesses this message used to end with — a user told "an OOM kill, a
#: cancel, the app quitting, or the machine sleeping" has been told nothing,
#: whereas a SIGKILL narrows it to the first and a SIGTERM to the middle two.
_KILLED_BY = {
    "SIGKILL": (
        "it was killed by SIGKILL (signal 9) — on an install this size that is "
        "almost always an out-of-memory kill (a large `uv sync` on a machine "
        "under memory pressure), or a force quit"
    ),
    "SIGTERM": (
        "it was asked to stop (SIGTERM) — the ✕ on the download row, an unload, "
        "or the app quitting mid-install"
    ),
    "SIGSEGV": (
        "it crashed on startup (SIGSEGV) before it could run or log anything — "
        "which is what a spawn that took the fork() path out of the server "
        "process looks like (D277); please report it"
    ),
    "SIGBUS": (
        "it crashed on startup (SIGBUS) before it could run or log anything; "
        "please report it"
    ),
    "SIGHUP": (
        "it was hung up on (SIGHUP) — the session that started it went away "
        "before it could detach"
    ),
}


def _crash_diagnosis(key: str, data: dict) -> str:
    """What to tell the user about a worker that died without finishing.

    The message this replaces said only "see worker.log", and that was a dead
    end in the common case: the worker puts its diagnostics in the RECORD (uv's
    stderr verbatim), so worker.log holds only raw child output — and a worker
    that was KILLED never wrote any. Users followed the message to an empty
    file and had nothing.

    So the message says what is actually known. The record carries how far it
    got, which is the useful half and was being thrown away by overwriting it
    with a generic string. And the log is STAT'd rather than merely pointed at,
    because "empty" is itself the diagnosis: a worker that failed writes to it,
    a worker that was killed cannot, so an empty log narrows the cause to the
    handful of things that kill a process outright.

    **And when we reaped the worker ourselves, the guess becomes a fact.**
    `_pid_alive` is the one place a `waitpid` status exists, and it was being
    thrown away — so a message written FROM that status ("killed by SIGKILL",
    "asked to stop (SIGTERM)") replaces the list of four things it might have
    been. That list was the honest answer while the status was unavailable, and
    it is still what a foreign or already-reaped pid gets; it is not what a
    worker this server spawned and buried should get.
    """
    directory = progress_dir(key)
    try:
        log_size = os.path.getsize(os.path.join(directory, "worker.log"))
    except OSError:
        log_size = -1  # missing entirely

    stage = data.get("stage") or "unknown"
    detail = str(data.get("detail") or "").strip()
    head = f"the installer exited without finishing (last stage: {stage}"
    head += f" — {detail})" if detail else ")"

    if log_size > 0:
        return f"{head} — see worker.log in {directory}"
    ending = _how_it_ended(data.get("pid"))
    log = f"worker.log in {directory} is " + ("empty" if log_size == 0 else "missing")
    if ending:
        # The status names the cause, so the log's emptiness is corroboration
        # rather than the argument, and it comes second.
        return (f"{head} — {ending}, and {log}, so there is nothing more it could "
                "tell us. Re-opening the page retries it.")
    return (
        f"{head} — and {log}"
        + ", which means it was killed rather than failing: an out-of-memory kill "
        "(a large `uv sync` on a machine under memory pressure), a cancel, the app "
        "quitting, or the machine sleeping mid-install. Re-opening the page retries it."
    )


def progress(key: str) -> dict | None:
    """The install's current state, or None when it was never started.

    A claim and a progress record are two facts about ONE state, and this function
    owns the question. The claim is created before `_spawn`, and the parent's first
    `_write` lands only after `Popen` returns — a fork/exec of a Python
    interpreter. For that whole window "claim present, no record" is what a
    perfectly healthy install looks like, and answering None for it means "never
    started": runtime.js treats a null record as a hard failure ("the installer
    left no progress record"), so the first open of a PEP 723 template could fail
    while the install it was waiting on ran to completion.

    Fixed here rather than in `start()`'s join branch because the poll is a
    SEPARATE request: a synthetic record in one response body does nothing for the
    GET /api/env/progress that follows it, nor for a reloaded page that polls
    without ever having POSTed.

    Past `_CLAIM_GRACE_S` a claim with no record is not "starting" any more — the
    server died between claiming and writing — and saying "starting" forever would
    wedge the key with a poll that never ends. So it resolves as
    done-with-an-error: the installer never got off the ground, which the caller
    can show and retry (and the retry's `_claim` takes the stale claim over). The
    grace window is `_claim_within_grace`'s, shared with `_claim_is_stale` so the
    two agree by construction.
    """
    prog = _recorded_progress(key)
    if prog is not None:
        return prog
    if not valid_key(key):
        return None
    claim = _claim_path(key)
    if not os.path.exists(claim):
        return None
    if _claim_within_grace(claim):
        return {"stage": "spawn", "pct": STAGE_PCT["spawn"],
                "detail": "an installer for these packages is starting",
                "done": False, "error": None, "pid": None, "ts": time.time()}
    return {"stage": "done", "pct": 100, "detail": "the installer never started",
            "done": True, "pid": None, "ts": time.time(),
            "error": "the installer never started — see worker.log in "
                     + progress_dir(key)}


def _permanent_failure(key: str, project_dir: str) -> dict | None:
    """The last recorded attempt for `key`, if it is a verdict retrying can
    never change — right now, only `platform_incompatible` (the worker sets it,
    with the `pyproject.toml` digest it was reached against, only when a
    `--no-build` refusal names a package published solely for a platform this
    machine is not — see `_env_install_worker.install`'s except block).

    Returns None for every case a retry might legitimately fix: no record yet,
    a record that is not `done`, an ordinary resolver failure or `needs_build`
    (compiling from source is a real if slow option; a click away), a
    cancelled run or a crash-diagnosed record (`_recorded_progress` covers
    both — neither carries `platform_incompatible`), and — the invalidation —
    a record whose `manifest_digest` no longer matches the project's CURRENT
    `pyproject.toml`. That last one is deliberate and load-bearing: editing the
    manifest to drop the un-installable dependency must make the next `start()`
    call run for real, not repeat a verdict about a manifest that no longer
    exists.

    Deliberately narrow rather than "any terminal error, twice in a row": a
    network failure, a timeout, or a cancelled run are all transient, and
    poisoning one of those would strand an offline user, or one whose first
    attempt was simply too slow, on a permanent-looking error for good.
    """
    from fused_render import projectenv

    record = _recorded_progress(key)
    if not record or not record.get("done") or not record.get("platform_incompatible"):
        return None
    if record.get("manifest_digest") != projectenv.state_digest(project_dir):
        return None
    # A release can fix this with a corrected `uv.lock` alone (D1824). A verdict
    # with no failure on file is an older app's: tried once more, which files one.
    from fused_render import _env_install_worker as worker

    failed = _failure_on_file(project_dir)
    if failed is None or failed.get("wanted") != worker.wanted_digest(project_dir):
        return None
    return record


def _in_flight(key: str) -> bool:
    prog = progress(key)
    return bool(prog) and not prog.get("done")


def _claim(key: str) -> bool:
    """Win the exclusive right to spawn the installer for `key`.

    `progress()` then `_spawn()` is a check-then-act: two callers can both see
    "not running" and both spawn. That is not theoretical here — the endpoints
    are sync `def`, so FastAPI runs them in a threadpool, genuinely
    concurrently — and two workers building one venv directory is exactly the
    race `fused`'s in-process lock cannot cover: the loser dies on a half-built
    `<venv>/bin/python`.

    So the claim is an `O_CREAT|O_EXCL` create, which the OS makes atomic (the
    same primitive `warm_fused_backend_venv` uses in the test suite). A claim
    left behind by a finished or dead installer is taken over (`_claim_is_stale`),
    and if someone else wins that takeover we join them rather than spawn a
    second worker.
    """
    os.makedirs(progress_dir(key), exist_ok=True)
    claim = _claim_path(key)
    for attempt in (1, 2):
        try:
            fd = os.open(claim, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            if attempt == 2:
                return False  # another caller took it over first — join them
            if not _claim_is_stale(key, claim):
                return False
            try:
                os.unlink(claim)
            except OSError:
                return False
            continue
        except OSError:
            return False
        try:
            os.write(fd, f"{os.getpid()} {time.time()}\n".encode())
        finally:
            os.close(fd)
        return True
    return False


def _claim_is_stale(key: str, claim: str) -> bool:
    """May we take over an existing claim?

    Deliberately NOT just `not _in_flight(key)`. The claim is created *before*
    the installer's first progress record exists, so "claim present, no record"
    is the normal state for the microseconds a competing caller spends inside
    `Popen` — reading that as stale is what let sixteen concurrent callers spawn
    six workers while the O_EXCL create was working perfectly. (Measured; that is
    how this function came to exist.)

    So: with a record, the RECORD decides — `_recorded_progress` has already reaped
    a dead worker into `done`. Without one, only age can distinguish "mid-spawn"
    from "the server died between claiming and writing", and the grace window is
    short enough that a genuine crash self-heals rather than wedging the key.

    Deliberately `_recorded_progress`, not `progress()`: `progress()` reports a
    fresh claim as in flight, so consulting it here would let a claim vouch for
    itself and no claim could ever be taken over. Same grace window either way —
    `_claim_within_grace` is the single definition — but the evidence for "someone
    is behind this claim" must come from something other than the claim's own
    existence.
    """
    prog = _recorded_progress(key)
    if prog is not None:
        return bool(prog.get("done"))
    return not _claim_within_grace(claim)


def uv_bin() -> str | None:
    """Path to the uv binary the venv builder should use, or None.

    A packaged build must not depend on the user's PATH, so the resolution order is:

      1. FUSED_RENDER_UV_BIN, if it points at a real file;
      2. the interpreter's OWN directory — where the Linux AppImage
         (`usr/python/bin/uv`, build_linux_appimage.sh:88) puts it;
      3. `Contents/Resources/bin/uv`, the macOS bundle's separate `bin` dir
         (build_dmg.sh), which is not beside the interpreter;
      4. whatever is on PATH (dev checkout).

    Steps 2 and 3 are both needed because the packaged builds disagree on
    the layout. Probing only the macOS one meant the uv that Linux
    already ships went unused unless its directory happened to be on PATH — not a
    crash there (that build carries a real CPython with `venv` and `pip`, so the
    fallback works) but a silently-unused bundled tool.

    This matters more than a convenience wrapper: `fused`'s venv builder calls
    `shutil.which("uv")` and falls back to `<python> -m venv`, and the macOS
    bundle contains **no `venv`, `ensurepip` or `pip` module at all** — measured
    on an installed DMG, the fallback fails with "No module named venv". Without
    uv on the worker's PATH the install loader cannot build anything on macOS.

    Step 2 is a plain path probe and deliberately does NOT gate on
    `sys.frozen == "macosx_app"`. py2app's
    boot script is what sets `sys.frozen`, so anything that reaches this code
    without going through the app launcher — a subprocess, a smoke test, a future
    entry point — would silently miss the bundled uv and fall back to a `venv`
    module the bundle does not contain. A stat costs nothing and cannot be wrong
    about whether the file is there; this exact failure cost a debugging cycle.
    """
    override = os.environ.get("FUSED_RENDER_UV_BIN")
    if override and os.path.isfile(override):
        return override
    exe_dir = os.path.dirname(os.path.abspath(sys.executable))
    candidates = (
        os.path.join(exe_dir, "uv"),                                    # Linux
        os.path.join(os.path.dirname(exe_dir), "Resources", "bin", "uv"),  # macOS .app
    )
    for candidate in candidates:
        if os.path.isfile(candidate):
            return candidate
    return shutil.which("uv")


def _worker_env() -> dict:
    """Environment for the installer worker, with the bundled uv reachable.

    `fused` finds uv via `shutil.which`, i.e. PATH — so a uv that ships inside
    the .app has to be put ON the PATH rather than merely located. Prepended, so
    the bundled one wins over an older system uv.
    """
    env = dict(os.environ)
    uv = uv_bin()
    if uv:
        env["PATH"] = os.path.dirname(os.path.abspath(uv)) + os.pathsep + env.get("PATH", "")
    return env


def _spawn(key: str, project_dir: str, acquire_python: str | None = None,
           allow_build: bool = False) -> int:
    """Launch the detached worker; returns its pid.

    Detached so the build outlives the request that started it and any page
    reload — but on POSIX the CHILD is what detaches itself, with `os.setsid()`
    as the first statement of `_env_install_worker.main`, rather than this
    Popen passing `start_new_session=True`.

    **That split is the whole point, and it is D277's crash one layer down.**
    `start_new_session` forces CPython off `posix_spawn` and onto `fork()+exec`
    (see `subprocess.Popen._execute_child`: the fast path requires
    `not close_fds and not start_new_session`), and this spawn happens in the
    SERVER process, where PROJ is resident — so `fork()` ran PROJ's
    `pthread_atfork` child handler, which `sqlite3_close()`s a handle that is no
    longer valid, and the worker took SIGSEGV at ~1ms, before exec.

    The user-visible shape of that is worth naming, because it is deliberately
    hard to read: the worker dies before it can write ANYTHING, so `worker.log`
    is empty, `progress.json` still holds the parent's `spawn` record, and
    `_crash_diagnosis` reports an installer that "was killed rather than
    failing". The install never started, the page retries, and it fails again
    the same way for as long as the server process lives — which for a runner
    environment (`fused_render.ai.supervisor._ensure_venv`) means a model that
    can never be loaded.

    `close_fds=False` is what puts this on `posix_spawn`, and it costs nothing:
    every fd Python opens is non-inheritable by default (PEP 446), so the
    detached worker inherits the log file it is given and not the server's
    sockets. `os.setsid()` in the child then restores everything
    `start_new_session` bought — a session and process group of its own, so
    `_kill`'s `killpg` reaches the `uv` it is waiting on, and so a terminal
    signal aimed at the server does not take the download with it. The window
    between exec and that call is a few milliseconds, and `_kill` already
    handles a pid that is not (yet) a group leader.

    Every path the worker needs travels in argv rather than being re-derived
    there, because the worker must not import `fused_render` (D152: importing the
    package in a detached child is a bootstrap that broke once already) and so
    cannot call `projectenv` itself. Two independent derivations of the venv
    directory is exactly how a loader ends up filling a directory no run reads.

    The uv cache slot (4) carries the SAME empty-string-means-None idiom slots
    5 and 6 use, for the same reason: `projectenv.uv_cache_dir()` answers
    `None` — "let uv pick its own default" — whenever `FUSED_RENDER_HOME` is
    not set, which argv cannot carry directly. See that function for why an
    explicit sibling cache is no longer the unconditional default.

    Slot 5 is the base interpreter — `uv sync --python`. The backend's
    `_python_executable()` rather than the worker's own `sys.executable`: the
    backend runs the code, so its interpreter and the environment's have to be
    one choice. argv cannot carry None, so the empty string stands for it and the
    worker falls back to its OWN `sys.executable` — deliberately not to the pinned
    `SCRIPT_PYTHON_VERSION`. Passing the version string where uv expects an
    interpreter was a real bug once; see the worker's `_PINNED_PYTHON_VERSION`
    (D214).

    `acquire_python` (slot 6, same empty-string-means-nothing idiom) asks the worker
    to DOWNLOAD that Python version and stop, rather than build a venv (D214). It
    cannot do both in one run: the interpreter is reported under
    `PYTHON_BOOTSTRAP_KEY` and the packages under the project's own key, and one
    worker reports under one key.

    Slot 7 is `allow_build`, `"1"` or `""` — whether a dependency with no
    matching wheel may fall back to building from source (see `_build`'s
    `--no-build`). Off by default: a source build runs code the manifest never
    named as a dependency (the package's own build backend), and the whole
    point of the install-consent prompt this feeds is that nothing runs
    without being asked first. The one caller allowed to set it True is
    `/api/env/install`'s retry after the resolver's own no-wheel error —
    `runtime.js` re-prompts naming the specific package before making it.
    """
    from fused_render import projectenv

    worker = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_env_install_worker.py")
    d = progress_dir(key)
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "worker.log"), "ab") as logf:
        child = subprocess.Popen(
            [sys.executable, worker, key, d,
             os.path.abspath(project_dir), venv_dir_for(project_dir),
             # Empty means "let uv pick its own default cache" — the SAME
             # empty-string-means-None idiom slots 5 and 6 already use, and
             # `projectenv.uv_cache_dir()` returns exactly that (`None`)
             # whenever `FUSED_RENDER_HOME` is not set. See that function
             # for why: an explicit sibling cache used to be unconditional,
             # and fragmented per branch as a result.
             projectenv.uv_cache_dir() or "",
             _python_executable() or "", acquire_python or "",
             "1" if allow_build else ""],
            stdout=logf, stderr=logf, stdin=subprocess.DEVNULL,
            env=_worker_env(), close_fds=False,
        )
    # Recorded before the pid reaches anyone else: `_pid_alive` reaps only pids in
    # here, so a worker missing from the set would never be reaped and a dead one
    # would read as alive forever (the zombie trap `_pid_alive` describes).
    _SPAWNED.add(child.pid)
    return child.pid


def _reported(key: str, record: dict, claimed: bool = False) -> dict:
    """`record` plus the key it belongs to, for the response body only.

    `claimed` is whether THIS CALL is the one that spawned the installer, as
    opposed to one that joined an install already running (or found nothing to
    do). Only the owner may cancel: the key names the SHARED install, so a
    caller holding a key alone cannot tell the two apart — which is how
    cancelling one AI model download tore down an environment build that every
    other download of that runner was waiting on. It stays out of `progress()`
    on purpose: it is a fact about this call and not about the install, and a
    polled record carrying it would mean something different on the next read.

    The caller (/api/env/install) hands the client a key to poll with, and it must
    be the key this install actually reports under rather than one recomputed from
    the requirements. Two independent derivations is one too many: in bootstrap mode
    they disagree BY DESIGN (`PYTHON_BOOTSTRAP_KEY` vs the venv key), so the page
    would poll for a record that does not exist and fail an install running fine —
    and even when they agree, readiness can flip between the two calls, which is
    exactly the window a fast interpreter download opens.

    Added to the returned copy only, never to what `_write` puts on disk: the record
    ON DISK is the shape `templates/docs/install_worker.py` also writes, and the page
    shell polls one shape.
    """
    return {**record, "key": key, "claimed": claimed}


# How often the mirror thread below re-reads `progress(key)`. Matches
# `ai/supervisor.py`'s own bring-up loop (`time.sleep(0.5)`), which polls the
# identical file for the identical reason — a shorter interval buys nothing a
# human can perceive on a multi-second-to-multi-minute download, and a longer
# one delays the dock noticing a cancel request.
_JOB_MIRROR_POLL_S = 0.5

# `jobs.py`'s own message for a record `cancel()` (above) wrote: the ONE error
# string that means "the user asked to stop", as opposed to a genuine resolver
# failure. Matched verbatim rather than inferred from context, because the
# mirror thread and `cancel()` do not otherwise share any state — the string
# IS the signal.
_CANCELLED_ERROR = "the install was cancelled"


def _claim_token(key: str) -> bytes | None:
    """The on-disk claim's own content — `f"{pid} {time}\\n"`, from `_claim`
    — or None if there is currently no claim at all.

    This is the one thing that changes identity between two attempts on the
    SAME key: `_claim` never rewrites a live claim in place, only creates one
    (first attempt) or unlinks-then-recreates one it is taking over from a
    finished or dead installer (a retry). Reading it back is how a mirror
    thread tells "still my attempt" from "a later attempt already took this
    key over" without any state of its own to compare against.
    """
    try:
        with open(_claim_path(key), "rb") as f:
            return f.read()
    except OSError:
        return None


def _mirror_into_jobs(key: str, project_dir: str, downloading_python: bool = False) -> None:
    """Give this install a row in the shell's jobs dock, for as long as it can
    run — which can outlive the request that started it. `_spawn` detaches the
    worker on purpose (see its own docstring), and the page that clicked
    Install may navigate away, close its tab, or simply be a page whose script called
    `envinstall.start` through some path with no loader UI of its own at all
    (`ai/supervisor.py` is exactly that). A report driven by the PAGE cannot
    cover any of those: the moment its document goes away, the row the jobs
    dock already understands as "stalled" (`jobs.py`'s `STALE_AFTER_S`) is
    what a page-driven report would produce — which is precisely the case
    this dock exists to make visible instead of hiding.

    So the SERVER mirrors it, in a short daemon thread reading `progress(key)`
    on a plain poll loop and writing what it sees into `jobs.upsert(...,
    server=True)` under a deterministic id (`sys:env-install:<key>`) — a
    `sys:` id because the row belongs to a build THIS PROCESS is running, not
    to whichever page happened to trigger it (jobs.py's OWNER_SERVER: the
    dock's ✕ becomes a real cancel, not a request the reporter might ignore).

    The thread is the STOP condition's owner too: it exits the moment
    `progress(key)` reports `done`, and on the way there, it is what turns a
    press of the dock's own ✕ (`jobs.request_cancel`, read back as
    `cancel_requested` on the record `upsert` returns) into the SAME
    `envinstall.cancel(key)` the loader's own Cancel button calls — one
    cancellation path for both surfaces, rather than the dock's ✕ silently
    doing nothing because nothing downstream ever reads it.

    ONE THREAD PER CLAIM, not per job id: because the job id is deterministic
    per key, a retry landing inside this thread's own poll window reuses it
    while THIS thread is still running — `start()` unlinks `progress.json`
    and takes over the claim before spawning the new worker and starting a
    second `_mirror_into_jobs`. This thread captures the claim's own content
    (`_claim_token`, above) the moment it starts, and every tick reconfirms
    the claim on disk still matches before touching the row at all. The
    retry's takeover unlinks-and-recreates the claim, so the instant that
    happens this thread's token check fails and it steps aside quietly —
    no upsert, no cancel — leaving the row to the NEW thread the retry
    started, which opens with its own fresh upsert. Two threads never both
    drive the row: the loser of the token check ends before it would have
    read the stale synthetic "spawn" record `progress()` hands out for the
    new claim, which is what used to keep it looping alongside the new
    thread believing nothing had finished yet.

    The SAME reuse is why a stale `cancel_requested` cannot survive to the
    new attempt on its own: `jobs.upsert`'s state-transition rule only clears
    it on a transition INTO a terminal state, so a mirror thread that never
    got there (this thread's own `jobs.upsert` calls are best-effort) can
    leave the row `running` with the flag still set for the next attempt to
    inherit. The `jobs.clear_cancel_requested` call below disowns
    that inherited flag just BEFORE the opening upsert, on every attempt —
    a ✕ pressed after that point still sets it normally, through the same
    `jobs.request_cancel` the dock always used.

    Best-effort throughout: a `jobs.upsert` failure must never take the
    install down with it, only leave its dock row missing or stale for one
    tick — which the dock already renders honestly.

    `downloading_python` is `start()`'s own `acquire_python` flag, one call
    earlier: D214's bootstrap round reports under `PYTHON_BOOTSTRAP_KEY`
    rather than the project's venv key, and `_mirror_into_jobs` runs once
    for THAT round and again, separately, for the packages round that
    follows once the interpreter is pinned — two real rows for two real
    downloads, under two different job ids (the key differs), so this is not
    the duplicate-row problem `report_job=False` exists to fix. But both
    rounds used to share the SAME title, `f"Preparing {display_name}"` —
    which reads as a bug (a row that finishes and appears to instantly start
    over) rather than as two distinct pieces of work, and round 1's title
    was also wrong on its own terms: it is downloading a Python interpreter,
    not preparing the project. `downloading_python=True` gives it a title
    that says so.
    """
    from fused_render import jobs, projectenv
    from fused_render._view_url_codec import canonical_fs_path

    job_id = f"sys:env-install:{key}"
    # Named `app_name`, not `name`: the loop a few lines into `run()` below
    # (`for name in ("done", "total")`) shadows a bare `name` on every tick,
    # and the `platform_incompatible` branch further down needs THIS value
    # (the project's display name, not "done" or "total") to compose its own
    # message.
    app_name = projectenv.display_name(project_dir)
    title = f"Downloading Python for {app_name}" if downloading_python else f"Preparing {app_name}"
    # Captured NOW, before the thread even starts: this is the claim THIS
    # call's `start()` just (re)created, one line above in every caller. A
    # later retry's takeover replaces it, which is exactly the change this
    # thread must notice.
    claim_token = _claim_token(key)

    def superseded() -> bool:
        current_token = _claim_token(key)
        return (
            claim_token is not None
            and current_token is not None
            and current_token != claim_token
        )

    def run() -> None:
        # A mirror from an earlier attempt that starts late must not touch the
        # row a retry already owns: clearing the flag / reopening it would
        # erase a ✕ pressed on the retry's row. (No lock serializes claim
        # takeover — it is an O_EXCL create — so a takeover between this check
        # and the upsert below is a residual window we accept.)
        if superseded():
            return
        try:
            # Disown a flag a previous attempt's dead mirror left set (see the
            # docstring) BEFORE the opening upsert, never after: once that
            # upsert has created/reopened the row it is visible to the dock,
            # and a ✕ pressed in the gap before a trailing clear would be
            # wiped and the cancel silently lost.
            jobs.clear_cancel_requested(job_id)
            jobs.upsert(
                {"id": job_id, "title": title, "kind": "task",
                 "state": jobs.RUNNING, "cancellable": True, "message": "",
                 # A venv build is raised by the app whose environment it is
                 # building, not by whichever page's request happened to
                 # trigger it first — "App install" names that consistently
                 # across every caller of `install()`.
                 "origin": "App install"},
                # The app folder whose environment this is — already resolved
                # above as `project_dir` for the title, and the only sensible
                # destination for a row that says an app's install failed: an
                # app-doctor error or a stalled venv build points squarely at
                # that folder. Canonical form, like every other fs path a
                # row's `page` carries — a page is compared against the
                # canonical spelling everywhere else it is stored or read.
                page=canonical_fs_path(str(project_dir)), server=True,
            )
        except (jobs.JobError, ValueError):
            pass
        while True:
            if superseded():
                # Superseded: a retry re-claimed this key before this thread
                # observed a terminal record. The retry's own thread owns
                # the row now — leave it alone. (`current_token is None` is
                # NOT this case — `_claim`'s own unlink-then-recreate takeover
                # briefly passes through no-claim-at-all, and treating that
                # instant as supersession would race the `prog is None`
                # branch below into wrongly diagnosing a live retry as a
                # vanished install.)
                return
            prog = progress(key)
            if prog is None:
                # The record AND the claim are both gone (an external
                # cache-clear under `progress_dir(key)`, say) — there is
                # nothing left to poll. Ending the row honestly beats
                # spinning on it forever, which a bare `or {}` here used to
                # do: `{}.get("done")` is always falsy, so `finished` could
                # never become True again.
                try:
                    jobs.upsert(
                        {"id": job_id, "state": "error",
                         "message": "the install's progress record disappeared"},
                        server=True,
                    )
                except (jobs.JobError, ValueError):
                    pass
                return
            fields: dict[str, Any] = {}
            detail = prog.get("detail")
            if isinstance(detail, str):
                fields["detail"] = detail
            for name in ("done", "total"):
                # `_UvProgress`'s byte counters (`_env_install_worker.py`),
                # when uv has printed enough to have any — None otherwise,
                # which `jobs.upsert` reads as "leave it indeterminate", the
                # same fallback `ai/supervisor.py`'s own mirror already relies
                # on for the identical fields.
                value = prog.get(f"bytes_{name}")
                if value is not None:
                    fields[name] = value
            if prog.get("bytes_total"):
                fields["unit"] = "bytes"
            error = prog.get("error")
            needs_build = prog.get("needs_build")
            platform_incompatible = prog.get("platform_incompatible")
            finished = bool(prog.get("done"))
            if finished:
                if error == _CANCELLED_ERROR:
                    fields["state"] = "cancelled"
                elif needs_build:
                    # Not a failure — a QUESTION on the page, awaiting the
                    # user's "Install anyway" (runtime.js's
                    # `confirmBuildRetry`). `error` still carries uv's raw
                    # refusal text (`_env_install_worker.py`'s `install`,
                    # SPEC PY-18), which is exactly the wrong thing to show
                    # in a notification: a stack of jargon a non-expert
                    # cannot act on. `jobs.py`'s `WAITING` state exists for
                    # exactly this row: non-terminal (nothing has actually
                    # finished — the question is still open), kept on the
                    # dock until dismissed the same as `error` (`jobs.py`'s
                    # `_sweep`), and rendered as a question rather than as
                    # "stopped" or "broken". If the user clicks "Install
                    # anyway", the retry POSTs to the same key, so
                    # `_claim`/`_spawn` reuse this same job id — this
                    # thread's own loop never assigns "running" again after
                    # this tick (`finished` is now True, so it returns
                    # below), so it is the RETRY's new `_mirror_into_jobs`
                    # thread and its own opening upsert that flips the row
                    # back — this branch is not the row's last word, only
                    # its word while the question is open.
                    fields["state"] = jobs.WAITING
                    fields["message"] = f"waiting for your approval to compile {needs_build}"
                elif platform_incompatible:
                    # A DIFFERENT `--no-build` refusal from the one above —
                    # `_env_install_worker.py`'s `_incompatible_platform_name`
                    # already determined this platform can never satisfy it
                    # (a macOS-only wheel set on Linux, say), so there is no
                    # question left to ask: this is a genuine, terminal
                    # failure, not a QUESTION the way `needs_build` is. Kept
                    # as an ordinary `error` row (sticky until dismissed, same
                    # as any other), but with a plain-language `message`
                    # instead of uv's raw stderr — `error` (below the `if`)
                    # still carries that verbatim, per SPEC PY-18.
                    fields["state"] = "error"
                    fields["message"] = (
                        f"{app_name} needs {platform_incompatible.get('package')}, which "
                        f"only runs on {platform_incompatible.get('platform')}. This app "
                        f"can't run on {platform_incompatible.get('current_platform')}."
                    )
                elif error:
                    fields["state"] = "error"
                    fields["message"] = str(error)
                else:
                    fields["state"] = "done"
            try:
                record = jobs.upsert({"id": job_id, **fields}, server=True)
            except (jobs.JobError, ValueError):
                record = None
            if finished:
                return
            if record is not None and record.get("cancel_requested"):
                cancel(key)
            time.sleep(_JOB_MIRROR_POLL_S)

    threading.Thread(target=run, name="env-install-jobs-mirror", daemon=True).start()


def start(project_dir: str, allow_build: bool = False, report_job: bool = True,
          user_confirmed_build: bool = False) -> dict:
    """Begin (or join) the install for `project_dir`; returns its progress.

    `report_job=False` opts out of `_mirror_into_jobs`'s generic
    `sys:env-install:<key>` jobs-dock row for a caller that already mirrors
    this exact install into its OWN row. `ai/supervisor.py` is that caller: an
    AI model's first load reports its bring-up under `job_id_for(model)` —
    same `uv sync`, titled with the model and carrying its own richer
    "Preparing X — installing…" detail — and without this flag the user saw
    TWO jobs-dock rows for one thing happening the moment a model needed its
    environment built. Default True: every other caller (the loader's own
    `/api/env/install`) has no row of its own for this key, so the generic
    mirror is the only one there ever is.

    `allow_build` reaches the worker only on the branch that actually spawns
    one — a caller that joins an install already running, or finds one already
    done, has no say over a `uv sync` invocation that either already happened
    or is somebody else's; the flag only ever governed on the FIRST call for a
    key. Default False, matching `_build`'s: every existing caller (the
    bundled AI runners, through `ai/supervisor.py`) keeps its `--no-build`
    behaviour unchanged, and the one caller that means to allow a source build
    (`/api/env/install`'s explicit retry, after the resolver's own no-wheel
    error) says so. A runner can also reach `allow_build=True` DECLARATIVELY —
    `[tool.fused-render.runner] allow_build = true` in its own manifest, read
    by `ai/supervisor.py._ensure_venv` via `projectenv.runner_allows_build` —
    on every automatic load, with no click at all; that is a separate thing
    from `user_confirmed_build` below and must not be conflated with it.

    `user_confirmed_build` governs ONLY the poisoned-record short-circuit
    below, and is deliberately a SEPARATE parameter from `allow_build`: the
    two answer different questions. `allow_build` says "may this attempt
    build from source" (a fact about the manifest or the click, forwarded to
    the worker); `user_confirmed_build` says "did an actual human just click
    'install anyway' on THIS call" (a one-time action that justifies
    distrusting a stale terminal verdict). `/api/env/install`'s retry sets
    both from the same request field, because for that caller they really are
    the same event. `ai/supervisor.py._ensure_venv` sets only `allow_build`
    (from the runner's manifest) and leaves `user_confirmed_build` at its
    default False — a folder's own `pyproject.toml` declaring it wants to
    build is a standing declaration, not a one-time click, and the two must
    not be conflated even though a run with `allow_build=True` can never
    actually reach the record this parameter guards (see that guard's own
    comment below for why, and for the honest account of what this
    parameter does and does not prevent).

    Idempotent in the two ways that matter: already installed is a no-op, and an
    install already running is joined rather than duplicated. Two workers running
    `uv sync` into one venv directory is a race nothing else covers — the loser
    dies on a half-built `<venv>/bin/python`.

    The returned record says which of the two happened: `claimed` is True only
    for the call that spawned the installer (see `_reported`). A joiner must not
    cancel what it merely joined, and the key cannot tell it apart.

    Keyed on the PROJECT, so this is also what makes a page calling five scripts
    from one folder install once: all five resolve to the same key, the first
    claims it and the other four join. (The client dedups too — see
    `runtime.js`'s `installEnv` registry — but that is about not issuing five
    POSTs; this is what makes five POSTs harmless if they arrive anyway.)

    When this machine has no pinned Python yet (D214) the FIRST thing installed is
    that interpreter, under `PYTHON_BOOTSTRAP_KEY` — every step below is written
    against a key rather than against a venv, so the claim, the join, the spawn
    record and the polling all apply unchanged. The client then re-runs, the
    interpreter resolves, and this function is called again for the packages
    themselves. Two visible rounds, because they are two downloads.
    """
    acquire_python = None if script_python_ready() else SCRIPT_PYTHON_VERSION
    key = PYTHON_BOOTSTRAP_KEY if acquire_python else venv_key_for(project_dir)
    if is_installed(project_dir):
        record = {"stage": "done", "pct": 100, "detail": "already installed",
                  "done": True, "error": None, "pid": os.getpid(), "ts": time.time()}
        _write(key, record)
        return _reported(key, record)
    # A key whose last recorded attempt failed for a reason THIS MACHINE can
    # never fix by retrying — a macOS-only wheel on Linux, the shape this
    # exists for — must not launch attempt N+1 just because something asked
    # again. Anything that remounts a page restarts the cycle with no memory
    # of the last try (a fresh JS context, a preview card cycling through
    # `preview-start.ts`'s 2 live iframes across many cards, a plain reload),
    # so the memory has to live here, keyed off the manifest rather than off
    # a count: `poisoned` is None the instant `pyproject.toml` changes, which
    # is what lets a user who drops the offending dependency retry for real.
    # `user_confirmed_build` is excluded on purpose — an explicit "install
    # anyway" click must always reach a real worker, never be answered out of
    # a record from a run that never even tried building from source.
    #
    # This is deliberately NOT `allow_build`: `ai/supervisor.py._ensure_venv`
    # passes `allow_build=True` automatically, on every load, for a runner
    # that DECLARES the opt-in table (ltx_video) — no click, ever. What this
    # guard actually keeps `allow_build=True` from doing is standing in for a
    # human's one-time "install anyway" consent: a folder's manifest saying
    # it wants to build is a standing fact, true on every call, and must not
    # be treated as the click this parameter is reserved for.
    #
    # It is NOT, and cannot be, what stops a poisoned `allow_build=True`
    # runner from respawning forever — that scenario is unreachable by
    # construction, not prevented by this check. `_env_install_worker.install`
    # only computes `needs_build` (and, downstream of it, the
    # `platform_incompatible` verdict `_permanent_failure` looks for) when
    # `allow_build` is False; a run made with `allow_build=True` can never
    # write a poisonable record in the first place, so there is nothing here
    # for `user_confirmed_build` to have bypassed. An ordinary resolver
    # failure (network, a bad pin, no `git` on PATH) never poisons for ANY
    # runner, opted in or not — `_permanent_failure`'s own docstring explains
    # why that is deliberately narrow — so "a failed automatic build is
    # retried on the next load" is the existing norm every runner already
    # gets, not a new exposure this opt-in introduces.
    #
    # The real, narrow residual case (not what this parameter addresses):
    # a runner folder has no user-facing "install anyway" retry at all
    # (`/api/env/install` derives its project from a page, never from
    # `ai/runners/*`), so a `platform_incompatible` record that somehow
    # predated a runner's `allow_build` opt-in, and whose `manifest_digest`
    # still matched, would have no in-app recovery path. In practice this is
    # mostly defused by the opt-in itself: adding the
    # `[tool.fused-render.runner]` table changes the manifest bytes
    # `projectenv.state_digest` hashes, which is exactly what
    # `_permanent_failure` compares — so the commit that opts a runner into
    # building invalidates any pre-existing poison record for it as a side
    # effect, `ltx_video` included.
    if not user_confirmed_build:
        poisoned = _permanent_failure(key, project_dir)
        if poisoned is not None:
            return _reported(key, poisoned)
    if not _claim(key):
        # Someone else owns this install — join it, and report exactly what a poll
        # would see. No synthetic record here any more: `progress()` covers the
        # instant between their claim and their first write, and it is the function
        # the client's NEXT request calls, so a second record shape written only
        # into this response body could disagree with the poll that follows it —
        # which is how "the installer left no progress record" reached a user whose
        # install was running fine. Non-None by construction: every path where
        # `_claim` returns False leaves a claim in place, and `progress()` reports a
        # claim.
        joined = progress(key)
        if joined is None:
            # Neither claimed nor joinable: `_claim` only gets here when the
            # filesystem refused the create/unlink. Said out loud rather than
            # returned as None — the endpoint turns a RuntimeError into a message
            # the user can read, and None would reach runtime.js as the very
            # "installer left no progress record" this function stopped producing.
            raise RuntimeError(
                "could not start or join an installer for these packages: "
                f"{progress_dir(key)} is not writable"
            )
        return _reported(key, joined)
    # This attempt owns the key now, so the PREVIOUS attempt's record must go.
    # `_write_if_absent` below deliberately cannot overwrite a record, so a failed
    # attempt's error left in place would become this attempt's answer: the loader
    # would show the old resolver failure the instant it opened while the new
    # worker downloaded fine behind it. Unlinked before `_spawn`, so the worker
    # cannot have written yet and nothing real is lost.
    try:
        os.unlink(_progress_path(key))
    except OSError:
        pass
    pid = _spawn(key, project_dir, acquire_python=acquire_python, allow_build=allow_build)
    # A row in the shell's jobs dock, for as long as this install can run —
    # which can outlive the request that started it (`_spawn` detaches the
    # worker on purpose, and the page that clicked Install may navigate away
    # or close). Started here, once per call, by the ONE call that actually
    # claimed the key: the four callers that would otherwise join a running
    # install never reach this line at all (see the `_claim` branch above).
    # A RETRY of a finished attempt does reach it again for the identical
    # key — a second call, not a second claimant — which can start a second
    # thread briefly alongside a first one still finishing its own poll
    # loop; `_mirror_into_jobs`'s own docstring is where that overlap is
    # actually resolved (the older thread notices its claim was superseded
    # and steps aside). Skipped when the caller said `report_job=False` — it
    # already mirrors this exact install into a row of its own (see the
    # parameter's own docstring).
    if report_job:
        _mirror_into_jobs(key, project_dir, downloading_python=bool(acquire_python))
    # Written by the PARENT, before the worker's first write lands, so the very
    # first poll after the click shows "starting" instead of "never started" —
    # and so `_in_flight` is true immediately, closing the double-click window.
    # It also carries the pid, which is what makes a worker that died before
    # writing anything (a failed exec) detectable at once rather than after the
    # claim's grace window.
    #
    # Create-if-absent, NOT a write: a fast worker's record is strictly better
    # than this one (it is the install's real state, and its pid is its own), so
    # it wins by construction rather than by hoping the parent got there first.
    # See `_write_if_absent`.
    from fused_render import projectenv

    record = {"stage": "spawn", "pct": STAGE_PCT["spawn"],
              "detail": f"starting installer for {projectenv.display_name(project_dir)}",
              "done": False, "error": None, "pid": pid, "ts": time.time()}
    if _write_if_absent(key, record) is None:
        # The worker beat us to it. Report what a poll would report — the same
        # rule as the join branch above, and for the same reason: a record shape
        # written only into this response body could disagree with the GET that
        # follows it.
        return _reported(key, progress(key) or record, claimed=True)
    # `claimed=True` on both, and on neither of the two returns above: this is
    # the only path that reached `_spawn`, and the ownership `claimed` reports is
    # ownership of that process (see `_reported`).
    return _reported(key, record, claimed=True)


def cancel(key: str) -> bool:
    """Kill the recorded installer; True if there was a live one to kill.

    The half-built venv dir is left as-is on purpose: it has no ready marker, so
    the worker removes and rebuilds it on the next attempt. The
    record is marked done-with-an-error so the poller stops and the page can say
    what happened rather than falling silent.

    An invalid key kills nothing. This is the endpoint that would otherwise read
    a `pid` out of an attacker-chosen file and signal it (see `valid_key`).

    Deliberately `_recorded_progress`, not `progress()`: a claim with no record yet
    has no pid to signal, and a "cancelled" record written into that window would
    be overwritten moments later by the spawner's own `_write` — the page would
    show cancelled and then watch the install continue. So cancelling inside the
    spawn window is a no-op that reports False.

    That False is a real answer and the client MUST act on it: runtime.js's
    `onCancel` reads `cancelled === false`, says the installer could not be
    stopped, and leaves the button live so a second press reaches the pid once the
    record carries one — and its resolve path honours the user's intent even if
    the install finishes anyway, so a dropped cancel can never end in the script
    running. It used to be dropped silently: "cancelling…" was overwritten by the
    next poll's detail and the cancelled run executed.
    """
    if not valid_key(key):
        return False
    prog = _recorded_progress(key)
    if not prog or prog.get("done"):
        return False
    pid = prog.get("pid", -1)
    killed = _kill(pid) if _pid_alive(pid) else False
    prog.update(done=True, error="the install was cancelled", stage="done",
                pct=100, ts=time.time())
    _write(key, prog)
    return killed
