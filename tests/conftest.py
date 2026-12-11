"""Redirect the shell home dir + Fused workspace dir to throwaway tmp dirs for
the whole test run.

Importing fused_render.server / .executor now stages the core templates into
home_dir()/.core-templates on import (core_templates.ensure_core_templates).
This runs at collection time — before any fixture — so the redirect must be
set here at conftest import, ahead of the first test-module import, or the
copy would land in the real ~/.fused-render.

FUSED_RENDER_DIR is redirected for the same reason: /api/config reads it (D81)
and the seed tests write into it, so no test may see the real ~/Fused.

CLAUDE_CONFIG_DIR likewise: several modules read Claude Code's config dir
(transcripts, settings, file history) and a test that wrote into the real
~/.claude would edit the developer's own Claude Code. Nothing syncs into it any
more — the user-level skill COPY is gone (D492 replaced it with the published
plugin, installed on a thread at startup and never from a request) — but the
redirect stays, because reading the real one is its own kind of wrong.

FUSED_RENDER_ENGINE is pinned to `builtin` for the same class of reason. D204
flipped the engine PREF's default to fused-when-available, so from then on the
executor an incidental `/api/run` test exercises depends on whether the optional
`fused` package happens to be importable in the environment — which is exactly
the install-order dependence D204 accepts for users and must not inherit into the
suite, where it would mean the call-log and template tests silently cover
a different runner on a machine with the extra installed. The tests that are
ABOUT the engine or the pref clear or set this variable themselves (see
test_server_engine.py and test_shell_prefs.py::_client).

Only allocate + register cleanup when the var is unset, so a caller that set it
(CI pointing at a real dir) still wins and we don't eagerly leak a mkdtemp we
never use. The dirs we create are removed at process exit.
"""
import atexit
import faulthandler
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import traceback
import types
from pathlib import Path

import pytest


# --- the pytest process must never leave its session or signal itself -------
# CI's `test-python` job lost an xdist worker (`[gwN] node down: Not properly
# terminated`, no traceback, a different "crashed" test every time) in about
# half its runs. One thing every such run had in common: three test files call
# a subprocess's real entry point IN-PROCESS (`index.worker.main`,
# `_env_install_worker.main`, `worker_base.serve`), and each of those starts
# with a real `os.setsid()`. Under `-n 0` that fails with EPERM (pytest leads
# its group) and is swallowed, so nobody saw it; in an xdist worker it
# SUCCEEDS, and from then on the worker leads its own session, its own process
# group (pgid == its pid) and an orphaned one at that. A `killpg(<pid>)` that
# used to be a harmless ESRCH — and many tests write `pid=os.getpid()` into
# fake run/pid files that cancel/stop code then signals — now reaches the
# worker itself. So, in THIS process (never a forked child, which must keep
# the real calls):
#   * `os.setsid()` is a recorded no-op — the in-process state `-n 0` always had;
#   * `os.kill`/`os.killpg` aimed at this process or its group raise instead,
#     and the test that did it fails by name at teardown (a raise on a
#     background thread would otherwise only be a warning);
#   * `os._exit` and a fatal SIGTERM/SIGHUP print a stack first, so the next
#     worker death names its cause instead of reading as "Not properly
#     terminated".
_TEST_PROCESS_PID = os.getpid()
_real_setsid = getattr(os, "setsid", None)
_real_kill = os.kill
_real_killpg = getattr(os, "killpg", None)
_real_os_exit = os._exit
_SELF_SIGNALS: list = []


def _in_test_process() -> bool:
    return os.getpid() == _TEST_PROCESS_PID


def _refuse_self_signal(call: str) -> None:
    where = "".join(traceback.format_stack(limit=12)[:-2])
    _SELF_SIGNALS.append(f"{call} on {threading.current_thread().name}:\n{where}")
    raise ProcessLookupError(f"tests/conftest.py refused {call}: it targets the pytest process")


def _guarded_setsid():
    if _in_test_process():
        return None
    return _real_setsid()


def _guarded_kill(pid, sig):
    # Windows has no signal 0. `os.kill(pid, 0)` there is CTRL_C_EVENT (and 1 is
    # CTRL_BREAK_EVENT): GenerateConsoleCtrlEvent, aimed at a console process
    # GROUP, and a pid that names no group can reach every process on the
    # console. The first full Windows run of this suite ended that way, as a
    # KeyboardInterrupt a third of the way in. So the test process never sends
    # one: the call is refused, and the test that made it fails by name.
    if sys.platform == "win32" and sig in (0, 1) and _in_test_process():
        _refuse_self_signal(f"os.kill({pid}, {sig!r}) [a console control event on Windows]")
    if sig != 0 and _in_test_process():
        own_group = os.getpgid(0) if hasattr(os, "getpgid") else None
        if pid in (0, _TEST_PROCESS_PID) or (own_group is not None and pid == -own_group):
            _refuse_self_signal(f"os.kill({pid}, {sig!r})")
        whose = _test_run_process(pid)
        if whose:
            _refuse_self_signal(f"os.kill({pid}, {sig!r}) [pid {pid} is {whose}]")
    return _real_kill(pid, sig)


def _test_run_process(pid, me=None, parent=None, worker=None, read=None) -> str:
    """What `pid` is when it belongs to THIS test run and is not the test
    process's own pid: a thread of this process, the xdist controller, or
    another xdist worker. "" for anything else.

    A test's fake process carries a made-up pid (`pid = 4242` is in a hundred
    test files), and when product code signals that number for real, whoever
    owns it on this machine dies. On CI it was an xdist worker, twice in one
    run of the matrix (PR #2510): `[gw1] node down: Not properly terminated`
    under a test that had nothing to do with it. Linux also takes a THREAD id
    there and delivers to the whole process, so the target only has to be a
    thread of a worker. Read from /proc, so this is Linux only (where CI
    runs); elsewhere it answers "" and the signal goes ahead as before."""
    me = _TEST_PROCESS_PID if me is None else me
    try:
        if read is None:
            with open(f"/proc/{int(pid)}/status", encoding="utf-8", errors="replace") as fh:
                text = fh.read()
        else:
            text = read(pid)
        fields = dict(line.split(":", 1) for line in text.splitlines() if ":" in line)
        tgid, ppid = int(fields["Tgid"]), int(fields["PPid"])
    except (OSError, ValueError, KeyError, TypeError):
        return ""
    if tgid == me:
        return "a thread of the pytest process" if pid != me else ""
    if worker is None:
        worker = bool(os.environ.get("PYTEST_XDIST_WORKER"))
    if not worker:
        return ""
    parent = os.getppid() if parent is None else parent
    if tgid == parent:
        return "the xdist controller of this run"
    if ppid == parent:
        return "another xdist worker of this run"
    return ""


def _guarded_killpg(pgid, sig):
    if sig != 0 and _in_test_process() and pgid in (0, os.getpgid(0)):
        _refuse_self_signal(f"os.killpg({pgid}, {sig!r})")
    return _real_killpg(pgid, sig)


def _loud_os_exit(code):
    if _in_test_process():
        sys.__stderr__.write(
            f"\n!!! os._exit({code}) called in the pytest process "
            f"(pid {_TEST_PROCESS_PID}) on {threading.current_thread().name}:\n"
            + "".join(traceback.format_stack()[:-1]))
        sys.__stderr__.flush()
    _real_os_exit(code)


if sys.platform == "win32":
    # Belt to the guard above: a CHILD of a test can still send a console
    # Ctrl-C (product code probing a pid with signal 0). Ignore Ctrl-C in this
    # process; children inherit the setting. Ctrl-Break still stops the run.
    import ctypes
    ctypes.windll.kernel32.SetConsoleCtrlHandler(None, True)

if _real_setsid is not None:
    os.setsid = _guarded_setsid
os.kill = _guarded_kill
if _real_killpg is not None:
    os.killpg = _guarded_killpg
os._exit = _loud_os_exit
for _signame in ("SIGTERM", "SIGHUP"):
    if hasattr(signal, _signame) and sys.__stderr__ is not None:
        try:
            faulthandler.register(getattr(signal, _signame), file=sys.__stderr__,
                                  all_threads=True, chain=True)
        except (AttributeError, ValueError, OSError):  # Windows / no usable stderr
            pass


@pytest.fixture(autouse=True)
def _no_self_signal():
    """Fail the test that aimed a signal at the pytest process (see above).

    Pending records are never cleared unreported: one left by a module- or
    session-scoped fixture (which runs before this one) fails the first test
    that sees it, and `pytest_sessionfinish` below catches any recorded after
    the last test's teardown. Each record carries its own stack, so the
    message names the real caller either way."""
    yield
    if _SELF_SIGNALS:
        seen = "\n".join(_SELF_SIGNALS)
        del _SELF_SIGNALS[:]
        pytest.fail("this test signalled the pytest process itself — under xdist "
                    "that silently kills the worker. Point the pid/pgid at a "
                    "child you spawned, or monkeypatch the kill.\n" + seen,
                    pytrace=False)

def pytest_sessionfinish(session, exitstatus):
    """The backstop for `_no_self_signal`: a self-signal recorded where no
    test's teardown could report it (a late fixture teardown) still fails the
    run."""
    if _SELF_SIGNALS:
        sys.__stderr__.write("\n!!! a fixture signalled the pytest process itself "
                             "(tests/conftest.py guard):\n" + "\n".join(_SELF_SIGNALS) + "\n")
        session.exitstatus = pytest.ExitCode.TESTS_FAILED


def pytest_collection_modifyitems(config, items):
    """CI sharding: FUSED_RENDER_TEST_SHARD=i/N keeps the tests whose node id
    hashes to shard i, so N jobs split one selection without a durations file.
    Per test, not per file: the three slowest files are ~23% of the suite, so a
    file split cannot balance. crc32 so every xdist worker picks the same set."""
    shard = os.environ.get("FUSED_RENDER_TEST_SHARD", "")
    if not shard or shard == "1/1":
        return
    import zlib

    index, total = (int(x) for x in shard.split("/"))
    keep, drop = [], []
    for item in items:
        mine = zlib.crc32(item.nodeid.encode()) % total == index - 1
        (keep if mine else drop).append(item)
    if drop:
        config.hook.pytest_deselected(items=drop)
        items[:] = keep


for _var, _prefix in (("FUSED_RENDER_HOME", "fused-render-tests-"),
                       ("FUSED_RENDER_DIR", "fused-render-tests-dir-"),
                       # SPEC §50: the log home is persistent (~/Library/Logs on
                       # macOS), so a test that reaches setup_logging, crashlog
                       # or the Apple helper must not write there.
                       ("FUSED_RENDER_LOG_DIR", "fused-render-tests-logs-"),
                       ("CLAUDE_CONFIG_DIR", "fused-render-tests-claude-")):
    if _var not in os.environ:
        _tmp = tempfile.mkdtemp(prefix=_prefix)
        os.environ[_var] = _tmp
        atexit.register(shutil.rmtree, _tmp, ignore_errors=True)


# --- machine-wide xdist worker budget -------------------------------------
# pyproject's `-n auto` gives every run one worker per CPU, so N agent
# sessions testing at once on one Mac meant N x cores workers. Each run now
# claims up to FUSED_RENDER_PYTEST_MAX_WORKERS (default 4) of the machine's
# `cpu_count` flock slots in the temp dir. The flocks live on fds this
# (controller) process never closes, so the kernel frees them when it exits,
# even on kill -9. Workers don't inherit the fds (Python fds are
# non-inheritable). No free slot -> 1 worker rather than blocking.
# Bypasses (xdist's own default applies): PYTEST_XDIST_AUTO_NUM_WORKERS set,
# CI set, Windows (no fcntl), FUSED_RENDER_PYTEST_BUDGET=0.
_HELD_XDIST_SLOTS: list = []
_XDIST_BUDGET_RESULT = None
_XDIST_BUDGET_INFO = None  # (workers, free_slots, total, cap) once the budget ran


@pytest.hookimpl(optionalhook=True)
def pytest_xdist_auto_num_workers(config):
    global _XDIST_BUDGET_RESULT, _XDIST_BUDGET_INFO
    if _XDIST_BUDGET_RESULT is not None:
        return _XDIST_BUDGET_RESULT
    if (os.environ.get("PYTEST_XDIST_AUTO_NUM_WORKERS") or os.environ.get("CI")
            or sys.platform == "win32"
            or os.environ.get("FUSED_RENDER_PYTEST_BUDGET") == "0"):
        return None
    args = list(getattr(config, "args", None) or [])
    if args and all("::" in a for a in args):
        # Only specific node ids: xdist startup costs more than the tests.
        _XDIST_BUDGET_RESULT = 0
        return 0
    import fcntl  # POSIX-only; an eager import would kill the suite on Windows

    total = os.cpu_count() or 1
    try:
        cap = int(os.environ.get("FUSED_RENDER_PYTEST_MAX_WORKERS", "4"))
    except ValueError:
        cap = 4
    cap = max(1, min(cap, total))
    slot_dir = Path(tempfile.gettempdir()) / "fused-render-pytest-slots"
    slot_dir.mkdir(parents=True, exist_ok=True)
    held = 0
    for i in range(total):
        fd = os.open(slot_dir / f"slot-{i}", os.O_RDWR | os.O_CREAT, 0o644)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            os.close(fd)
            continue
        _HELD_XDIST_SLOTS.append(fd)  # never closed: released on exit
        held += 1
        if held >= cap:
            break
    workers = max(1, held)
    _XDIST_BUDGET_INFO = (workers, held, total, cap)
    _XDIST_BUDGET_RESULT = workers
    return workers


def pytest_report_header(config):
    if _XDIST_BUDGET_INFO is None:
        return None
    workers, held, total, cap = _XDIST_BUDGET_INFO
    return [f"xdist budget: {workers} workers ({held} of {total} machine slots free; cap {cap})"]


def pytest_configure(config):
    # The Windows known-failures list (tests/_known_failures.py): on Windows,
    # listed tests are expected to fail and everything else must pass. Every
    # process applies it, workers included: it marks items at collection.
    import _known_failures
    _known_failures.install(config)
    # Controller only: nice is additive and workers inherit it.
    if (not hasattr(config, "workerinput") and not os.environ.get("CI")
            and os.environ.get("FUSED_RENDER_PYTEST_NICE") != "0"
            and hasattr(os, "nice")):
        try:
            os.nice(10)
        except OSError:
            pass

# A stable default executor for every test that reaches /api/run without caring
# which engine answers — see the module docstring. Not a tmpdir, so it gets its
# own line rather than a fourth entry above.
# No permission-card risk read (a model call) in any test that does not ask for one: agent._permissions would
# otherwise start a background model call for every parked Bash request it lists. Tests of the read clear this.
os.environ.setdefault("FUSED_RENDER_PERMISSION_RISK", "0")
os.environ.setdefault("FUSED_RENDER_ENGINE", "builtin")
# export_app_env() starts a probe that runs the developer's real login shell
# (login_path.py); no test should ever spawn it. test_login_path.py clears this
# for the one test that exercises start().
os.environ.setdefault("FUSED_RENDER_NO_LOGIN_PATH", "1")


# What the warm fixture's project folder declares (SPEC PY-16 — the environment
# is the FOLDER's, so the fixture hands back a directory rather than a header).
# `pip` because the dev-env recipe seeds it into this venv already, so uv resolves
# it from cache and the real-backend venv tests stay offline-safe — the assertions
# are about WHICH interpreter ran, never about the package.
WARM_DEPS = ["pip"]
WARM_PYPROJECT = (
    "[project]\nname = 'fused-render-warm'\nversion = '0.1.0'\n"
    'dependencies = ["pip"]\n'
)

# The FUSED_RENDER_HOME the warm venv was actually built under. The venv store is
# `<home_dir()>/venvs`, so a test whose own fixture redirects the home would look
# for the warm venv in a directory nobody built — this is what it restores.
WARM_HOME = None


@pytest.fixture(scope="session")
def warm_fused_backend_venv(tmp_path_factory):
    """Build one project venv once, serialized across xdist workers.

    Returns the PROJECT FOLDER it warmed: the environment belongs to the folder
    (SPEC PY-16), so a test that wants the warm venv puts its `.py` inside this
    directory. Every real-backend test that needs a venv at all uses this one
    folder, so they all want the same venv (a script in a folder with no
    `pyproject.toml` runs on the app's own interpreter — PY-17 — and builds
    nothing, which is why the declaration is what makes this fixture necessary). Creating it is guarded
    only by an in-process lock inside `fused`, which is no guard at all against
    `-n auto`: on a cold cache (a CI runner, always) N worker processes each
    find no ready-marker, each start building the same directory, and the losers
    die on `FileNotFoundError: <venv>/bin/python` mid-build. Cheap to reproduce —
    `rm -rf` the venv and run the engine tests — and it fails the *tests*, which
    reads as an engine bug rather than a test-harness race.

    So the first worker to arrive builds it while the others wait on a lock file
    in xdist's shared base temp dir (its `.parent` is common to all workers).
    O_CREAT|O_EXCL rather than `filelock`: no dependency, and the only thing
    needed is "exactly one process in here at a time".

    Two ways this fixture could look like it worked without working, both of
    which defeat its entire purpose by handing the race back:

      * breaking a lock a LIVE worker still holds. It writes its pid, and a
        waiter only steals the lock when that pid is gone (or the file is
        unreadable) AND it has not been touched for a while — a timeout alone is
        not evidence of a crash, since a cold `uv` build legitimately takes
        minutes. Two holders at once would be worse than no lock: whichever
        finished first would unlink the *other's* lock file, and every
        subsequent waiter would see a free lock.
      * ignoring the warm's outcome. `run_python` reports a venv-build failure
        as an `{ok: false}` dict rather than raising, so a discarded result
        means a failed warm releases the lock and lets every worker proceed into
        exactly the FileNotFoundError this exists to prevent — with a confusing
        downstream failure instead of the real error. The result is checked and
        the session fails loudly with the engine's own message.
    """
    import asyncio
    import time

    from fused_render import engine, envinstall

    if not engine.available():
        return None  # the tests that ask for this are skipped anyway

    # Build from THIS interpreter, whatever version it is (D214). Session-scoped, so
    # the function-scoped pin below has not run yet and the real resolution would
    # apply: on any runner that is not on the pinned 3.12 and has no uv-managed 3.12
    # — the `fused-engine` CI job is exactly that, deliberately pinned to 3.11 as the
    # extra's floor — `start()` correctly asks for the INTERPRETER first, under
    # `PYTHON_BOOTSTRAP_KEY`, and this fixture polls the venv key and sees nothing
    # ("the warm script venv was not built. last progress: None").
    #
    # Pinned rather than taught the two-round flow on purpose: what these tests need
    # is *a* working venv, not a particular Python, and making CI download 30MB of
    # CPython to satisfy a fixture buys nothing. The bootstrap flow has its own tests.
    envinstall._script_python = (None, True)

    # One shared project folder for every worker, in xdist's common base temp dir.
    # The venv key IS this path (projectenv), so all workers agree on the venv only
    # while they agree on the directory — which is why it is not per-worker tmp.
    global WARM_HOME
    WARM_HOME = os.environ.get("FUSED_RENDER_HOME")

    shared = tmp_path_factory.getbasetemp().parent
    project_dir = str(shared / "fused-render-warm-project")
    os.makedirs(project_dir, exist_ok=True)
    with open(os.path.join(project_dir, "pyproject.toml"), "w", encoding="utf-8") as fh:
        fh.write(WARM_PYPROJECT)

    lock = shared / "fused-bare-venv.lock"
    stale_after = 600  # a cold `uv venv` + install can legitimately take minutes
    give_up_at = time.monotonic() + 1800

    def _holder_gone() -> bool:
        """True when the lock's owner is provably not running any more."""
        try:
            pid = int(lock.read_text().strip() or 0)
        except (OSError, ValueError):
            return True  # unreadable/garbage: no owner to protect
        if pid <= 0:
            return True
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        except OSError:
            pass  # EPERM: someone else's live process — do not touch it
        return False

    fd = None
    while fd is None:
        try:
            fd = os.open(str(lock), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            if time.monotonic() > give_up_at:
                pytest.fail(
                    f"timed out waiting for another worker to build the fused "
                    f"backend venv (lock: {lock})"
                )
            try:
                idle = time.time() - lock.stat().st_mtime
            except OSError:
                continue  # holder released it between the open and the stat
            if idle > stale_after and _holder_gone():
                try:
                    os.unlink(str(lock))
                except OSError:
                    pass
            time.sleep(0.2)

    try:
        os.write(fd, f"{os.getpid()}\n".encode())
        # Drive the INSTALL LOADER, not /api/run. `run_python` deliberately no
        # longer builds a venv inline — a script whose header names something
        # uninstalled comes back as `needs_install` so the download happens off
        # the request path (SPEC PY-18). This fixture predates that and used to
        # rely on the inline build; when the contract changed it started failing
        # with `EnvNotInstalled`, which is the new behaviour working exactly as
        # designed. So it now does what a page does: ask for the install and wait.
        #
        # The point of the fixture is unchanged — serialize venv CREATION so N
        # xdist workers don't race on a half-built `<venv>/bin/python` — and it is
        # still done through our own API rather than fused internals.
        from fused_render import envinstall

        if not envinstall.is_installed(project_dir):
            envinstall.start(project_dir)
            key = envinstall.venv_key_for(project_dir)
            # Bounded and DIAGNOSTIC. `is_installed()` is the authority, not the
            # progress record: the venv existing is the thing the tests need, and
            # making bookkeeping the success condition is how a wait turns into a
            # hang. The budget is minutes rather than the quarter hour this first
            # had — a cold `uv venv` + install of one small package is seconds,
            # and anything slower is broken, not busy. On timeout the worker's own
            # log is printed, because "timed out" on its own says nothing.
            deadline = time.monotonic() + 300
            progress = None
            while time.monotonic() < deadline:
                if envinstall.is_installed(project_dir):
                    break
                progress = envinstall.progress(key)
                if progress and progress.get("done"):
                    break
                time.sleep(0.2)
            if progress and progress.get("error"):
                pytest.fail(
                    "could not build the fused backend's script venv, so the "
                    "real-backend tests would race on a half-built one: "
                    f"{progress['error']}"
                )
            if not envinstall.is_installed(project_dir):
                log = os.path.join(envinstall.progress_dir(key), "worker.log")
                tail = ""
                try:
                    with open(log, encoding="utf-8", errors="replace") as fh:
                        tail = fh.read()[-4000:]
                except OSError as e:
                    tail = f"(no worker log: {e})"
                pytest.fail(
                    f"the warm project venv ({project_dir}) was not built.\n"
                    f"last progress: {progress}\n"
                    f"venv dir: {envinstall.venv_dir_for(project_dir)}\n"
                    f"uv: {envinstall.uv_bin()}\n"
                    f"--- worker.log ---\n{tail}"
                )
    finally:
        # Released as soon as the venv exists — the lock serializes *creation*,
        # not the tests that use it.
        os.close(fd)
        try:
            os.unlink(str(lock))
        except OSError:
            pass
    return project_dir
# The template<->app env contract (SPEC PY-15): the server exports these before
# it serves, and `templates/shared/appenv.py` is the only reader. They are set
# with a plain os.environ assignment by design — every child process has to
# inherit them — which means a test that starts a server (or calls
# export_app_env directly) leaves them behind for every
# later test in the same worker. That leak is invisible and one-directional: the
# next test quietly answers against the previous test's home.
_APPENV_VARS = ("FUSED_RENDER_HOME_DIR", "FUSED_RENDER_ORIGIN",
                # D216: the skill plugin root a spawned claude session is handed.
                # Leaks the same way — a test that calls export_app_env would
                # otherwise leave a previous test's plugin path on every later
                # spawn's argv in the same worker.
                "FUSED_RENDER_SKILL_PLUGIN_DIR",
                # D360: the workbench skills root, published the same way and
                # leaking the same way — and it is published from a BACKGROUND
                # thread (canvases._kick_workbench_skills), so a leak here would
                # also arrive at an unpredictable moment in a later test.
                "FUSED_RENDER_WORKBENCH_PLUGIN_DIR")


@pytest.fixture(autouse=True)
def _pretend_desktop_app(monkeypatch):
    """Indexing defaults ON only inside the native desktop app
    (`prefs.is_desktop_app`); pytest sets no desktop env, so without this the
    suite would read as a browser install and every "default ON" premise
    would flip. Same reason dev runs are kept from affecting pytest. Tests of
    the default itself re-patch it; the test of `is_desktop_app` itself keeps a reference taken at
    import time, before this fixture runs."""
    import fused_render.shell.prefs as prefs_mod
    monkeypatch.setattr(prefs_mod, "is_desktop_app", lambda: True)


@pytest.fixture(autouse=True)
def _no_canvas_listing_warm_up(monkeypatch):
    """The launcher's registry starts a background canvas listing
    (`canvases.warm_listing`) when the baseline is missing — every test's —
    and the credentials it checks are the developer's real
    `~/.fused/credentials`, so it would run the real list helper against
    their account. Off for the suite."""
    from fused_render import canvases

    monkeypatch.setattr(canvases, "warm_listing", lambda env, usable=True: False)


@pytest.fixture(autouse=True)
def _no_archiving_of_missing_folders(monkeypatch):
    """The Tasks listing files away a task whose folder is gone from disk
    (`routers/tasks.py ARCHIVE_MISSING_FOLDERS`), and nearly every transcript
    the suite writes names a cwd that does not exist (`/p`). Off for the suite;
    the test of the pass itself (test_tasks_api.py, "gone folder") turns it
    back on."""
    from fused_render.server.routers import tasks as tasks_router
    monkeypatch.setattr(tasks_router, "ARCHIVE_MISSING_FOLDERS", False)


@pytest.fixture(autouse=True)
def _no_background_custom_naming(monkeypatch):
    """A status read copies a configured settings-file top level into
    `[envs.custom]` once, on a background thread (canvases.name_custom_once).
    Off for the suite: a thread outliving its test would run the CLI against
    whatever settings and prefs the next test repointed. Tests of the copy
    call `name_custom_once` themselves."""
    from fused_render import canvases

    monkeypatch.setattr(canvases, "_NAME_CUSTOM_STARTED", True)


@pytest.fixture(autouse=True)
def _no_real_session_count(monkeypatch):
    """The Claude session cap counts live hosts under the REAL runs tree, which
    on a developer machine with ten chats open would hold every scheduler test.
    No agent module means nothing is running; `tests/test_session_cap.py` and
    the cap tests stand their own agent in."""
    from fused_render import session_cap

    monkeypatch.setattr(session_cap, "_agent", lambda: None)


@pytest.fixture(autouse=True)
def _warm_run_off_by_default(monkeypatch):
    """`/api/run` claims pre-spawned idle interpreters by default (SPEC PY-20).
    Tests that spy `executor.subprocess.Popen` or assert the cold spawn flags
    must keep exercising the cold path, so every test starts with the switch off;
    `tests/test_warm_run.py` turns it on itself. Teardown kills any spare a test
    started so none outlives it."""
    monkeypatch.setenv("FUSED_RENDER_WARM_RUN", "0")
    yield
    from fused_render import warm_run

    warm_run.reset()


@pytest.fixture(autouse=True)
def _no_git_auto_sync_threads(monkeypatch):
    """App-made commits and app opens must not spawn real background git
    fetch/push threads in every unrelated test (they would outlive the test's
    tmp dirs). The suites that cover auto-sync (test_git_auto_sync.py,
    test_app_git.py's sync cases) switch it back on themselves."""
    from fused_render import git_upstream

    monkeypatch.setattr(git_upstream, "auto_sync_enabled", lambda: False)
    yield


@pytest.fixture(autouse=True)
def _no_dev_machine_mflux_registry():
    """No test reads THIS machine's installed mflux registry: the derived
    mflux variants (`formats.mflux_variant_recipe`) would otherwise make a
    dev box with the mflux venv installed resolve ids a CI box refuses. A
    test that wants a registry calls `formats.set_mflux_registry_reader`."""
    import sys

    from fused_render.ai.runners import formats

    def empty():
        formats.set_mflux_registry_reader(lambda: {})
        # The mflux worker imports its own top-level `formats` module, a
        # second instance with its own reader.
        worker_formats = sys.modules.get("formats")
        if worker_formats is not None and hasattr(worker_formats, "set_mflux_registry_reader"):
            worker_formats.set_mflux_registry_reader(lambda: {})

    empty()
    yield
    empty()


@pytest.fixture(autouse=True)
def _no_queue_manager_across_tests():
    """No test inherits another test's queue index.

    `queue_manager.get()` builds ONE manager per process and caches it, and that
    manager holds the state dir and the scheduler store it was built against —
    both of which are this test's `tmp_path`. Left standing, the next case in the
    same xdist worker would read back a line filed under a directory that no
    longer exists, and a folder would still be "owned" by a session from a test
    that finished minutes ago.

    Cleared on BOTH sides: before, because a module-scoped fixture may have built
    one before this test's dirs were in place, and after, because the suite must
    not leak one either way. A case that wants a manager installs it
    (`reset_for_tests(fake)`) or lets a door build it."""
    from fused_render import queue_manager

    queue_manager.reset_for_tests(None)
    yield
    queue_manager.reset_for_tests(None)


@pytest.fixture(autouse=True)
def _no_tasks_store_leases_across_tests():
    """No test inherits another test's machine-duties lease (B2).

    `tasks_store.acquire_lease_blocking` keeps the winning open file handle
    for the rest of the PROCESS's life, not the test's — and `STATE_DIR` is
    repointed at a fresh `tmp_path` every test (see `state_dir` fixtures
    across the suite). Left standing, a lease name reused by a later test in
    the same xdist worker would short-circuit to "already held" against a
    handle opened under a directory that no longer exists, instead of really
    acquiring one under the new test's dir."""
    from fused_render import tasks_store

    tasks_store.reset_leases_for_tests()
    yield
    tasks_store.reset_leases_for_tests()


@pytest.fixture(autouse=True)
def _no_share_rules_warm_guard_across_tests():
    """`share_file._kick_warm_once`'s "already kicked" flag is process state,
    not per-`create_app()` state — the same leak shape `_no_queue_manager_
    across_tests` above guards against, for the same reason (no `app` to key
    it off from `_cached_rules()`, which a lean server's first request calls
    with no startup hook having run first)."""
    from fused_render import share_file

    share_file.reset_for_tests()
    yield
    share_file.reset_for_tests()


@pytest.fixture(autouse=True)
def _no_real_fused_credentials(tmp_path_factory, monkeypatch):
    """The suite starts signed OUT of Fused, whatever the machine holds.

    `share_app._logged_in()` is a presence check on `~/.fused/credentials`. On
    a signed-in developer machine every full `create_app` startup then kicked
    the real share-rules warm (`_startup_warm_share_rules`), which spawns a
    `_fused_share_app.py` shim subprocess that outlives pytest (daemon thread
    + `subprocess.run`): ten orphaned shims per test_tasks_watch run. Tests
    that need a signed-in state set FUSED_RENDER_FUSED_CREDENTIALS themselves
    (a later monkeypatch wins over this one)."""
    monkeypatch.setenv(
        "FUSED_RENDER_FUSED_CREDENTIALS",
        str(tmp_path_factory.getbasetemp() / "no-fused-credentials"))


@pytest.fixture(autouse=True)
def _no_real_fused_settings(tmp_path_factory, monkeypatch):
    """The suite sees no `~/.fused/settings.toml`, whatever the machine holds.

    `canvases._fused_settings()` reads it per call, and its `[render]
    canvases_embed_proxy_enabled` turns the embed proxy on: a developer's own
    file would otherwise start a real proxy at their deployment from any test
    that reads canvases status, and make local runs differ from CI's (which
    has no file). Tests that need one point `_FUSED_SETTINGS_FILES` at it
    themselves (a later monkeypatch wins over this one)."""
    from fused_render import canvases, fused_envs

    nowhere = (str(tmp_path_factory.getbasetemp() / "no-fused-settings.toml"),)
    monkeypatch.setattr(canvases, "_FUSED_SETTINGS_FILES", nowhere)
    # fused_envs' own reader (the `fused` wrapper's, which has no canvases).
    monkeypatch.setattr(fused_envs, "SETTINGS_FILES", nowhere)


@pytest.fixture(autouse=True)
def _no_real_share_shim(monkeypatch):
    """No test may spawn the real `_fused_share_app.py` shim by accident.

    Tests that sign in on purpose (test_share_file_*) reach the lazy
    `_cached_rules()` warm, whose `subprocess.run` shim then outlives pytest as
    an orphan (it hangs on the network). A test that drives the shim stubs
    `share_app._run_shim` itself (a later monkeypatch wins over this one)."""
    from fused_render import share_app

    def _refuse(request, timeout):
        return None, share_app._error("the real share shim is disabled under pytest", 502)

    monkeypatch.setattr(share_app, "_run_shim", _refuse)


@pytest.fixture(autouse=True)
def _isolate_appenv_contract_vars():
    """Every test starts with the contract vars UNSET and cannot leak them.

    Unset is the honest default for a test: it is the state before any server
    has started, so a template under test either sets what it needs or exercises
    the documented no-server fallback."""
    saved = {v: os.environ.pop(v, None) for v in _APPENV_VARS}
    try:
        yield
    finally:
        for var, value in saved.items():
            if value is None:
                os.environ.pop(var, None)
            else:
                os.environ[var] = value


@pytest.fixture(autouse=True)
def _pin_the_script_interpreter_resolution():
    """Every test starts believing this machine's pinned Python is available.

    `envinstall.script_python()` (D214) resolves the interpreter script venvs are
    built from, and its answer depends on TWO things a test has no business
    depending on: the version of Python running the suite, and whether uv's managed
    registry happens to hold a 3.12 on this machine. Left alone, the whole suite
    would behave differently per interpreter — CI runs the matrix on 3.11/3.13,
    where the resolution goes to "no 3.12 yet", and `is_installed` then answers False
    for every requirement set, so tests about markers, probes and rebuild budgets
    would fail for a reason unrelated to what they assert.

    Pinned to `(None, True)` — "build from ours, and it is fine" — because that is
    what the resolution is for the interpreters this project ships on, and it is the
    pre-D214 behaviour, so tests written before the pin keep testing what they meant
    to. Tests that are ABOUT the resolution reset it (see `_fresh_script_python` in
    tests/test_env_install.py) and drive it explicitly.
    """
    from fused_render import envinstall

    envinstall._script_python = (None, True)
    try:
        yield
    finally:
        envinstall.reset_script_python_cache()


@pytest.fixture(autouse=True)
def _no_real_workbench_skills_clone(monkeypatch):
    """No test may clone the workbench skills repo for real (D360).

    The canvas paths kick `skill_plugin.fetch_workbench_skills()` off-thread, and
    it is genuinely reachable from the tests: several of them POST
    /api/canvases/clone or /api/canvases/sync/start, nothing is published under
    the per-run FUSED_RENDER_HOME, so the retry interval says "due" and a real
    `git clone https://github.com/fusedio/skills.git` goes out. That was
    happening — a `workbench-skills/` tree turned up under a test home — which
    makes the suite quietly network-dependent and slower, and would go red on an
    offline runner for a reason unrelated to what any test asserts.

    Stubbed as a plain FAILED git rather than an exception: the fetch swallows
    everything by design, so an exception would be invisible anyway, while a
    non-zero return code exercises the real "nothing to hand" path. Tests that
    are ABOUT the fetch stub `_git` themselves in the test body, which wins over
    this fixture.
    """
    import subprocess

    from fused_render import skill_plugin

    def no_network(args, timeout):
        return subprocess.CompletedProcess(
            list(args), 1, "", "refused by the test suite: no real clone")

    monkeypatch.setattr(skill_plugin, "_git", no_network)


@pytest.fixture(autouse=True)
def _no_schedule_loop_thread(monkeypatch):
    """No test may start the scheduled-messages daemon thread.

    `schedule.start()` runs from the app's STARTUP event, so any test that
    enters `with TestClient(create_app(...))` (the fs_raw proxies, parts of
    test_schedule_api) spawns the `fused-schedule` loop — a daemon that is
    never joined and ticks every POLL_INTERVAL_S for the REST OF THE WORKER
    PROCESS, reading FUSED_RENDER_HOME afresh each pass. A later test in that
    worker that seeds an overdue `pending` entry is then in a race: the leaked
    loop's catch-up tick can claim it (`pending` -> `sending`) between the seed
    and the request under test, at which point cancel rightly refuses it —
    test_archiving_cancels_the_work_and_files_the_session lost exactly that
    race on CI (`cancelled == 0`, fused-engine, 2026-08-19), with no spawn in
    its own window to explain it. Same shape of hole as the background threads
    below, with a sharper edge: a claimed entry SENDS — a real
    `claude --resume` against whatever the tmp store says.

    The tests that are ABOUT the loop call `schedule.tick()` directly with
    their own clock, and the one wiring test that asserts startup DOES call
    `start` monkeypatches it in its own body, which wins over this fixture."""
    from fused_render import schedule

    monkeypatch.setattr(schedule, "start", lambda: None)


@pytest.fixture(autouse=True)
def _no_tasks_watch_thread(monkeypatch):
    """No test may start the Tasks change-watcher thread.

    `tasks_watch.start()` runs from the app's STARTUP event like the schedule
    loop above, and would likewise outlive the test: a daemon that stats the
    DEVELOPER'S real ~/.claude/sessions every second and pushes their live
    sessions into a registry the tasks router then consults — so a test's
    transcript-only fixture could be told a session is `busy` by a claude the
    developer happens to be running. Tests that are about the watcher call
    `tasks_watch.tick()` themselves against a tmp dir."""
    from fused_render import tasks_watch

    monkeypatch.setattr(tasks_watch, "start", lambda: None)


@pytest.fixture(autouse=True)
def _no_bots_threads(monkeypatch, tmp_path_factory):
    """No test may start the bots' scheduler or the iMessage bridge.

    `bots.registry.start()` runs from the app's STARTUP event (`_startup_bots`)
    like the schedule loop above; the bridge thread it starts reads
    ~/Library/Messages/chat.db, which on a developer's Mac is a Full Disk
    Access prompt in the middle of a test run. Bots built by one test are
    forgotten before the next (the registry is process-wide). Tests about
    routines call `tick_routines()` themselves.

    `FUSED_RENDER_APP_HOME` points at an empty tmp dir too: `_startup_bots`
    also runs `fusedbot_import.import_once`, which otherwise finds the
    developer's real FusedBot tree under ~/.fused-render-app and copies
    hundreds of MB of Chrome profiles into the test home."""
    from fused_render.bots import registry as bots_registry

    monkeypatch.setenv("FUSED_RENDER_APP_HOME", str(tmp_path_factory.mktemp("no-fusedbot")))
    monkeypatch.setattr(bots_registry, "start", lambda: None)
    # The routines wake agent (registry.sync_wake -> schedule_wake.sync): under a venv python there is no app
    # bundle, so a sync REMOVES ~/Library/LaunchAgents/<bundle id>.schedule-wake.plist — the developer's real Tasks
    # wake agent. Tests reach it through every routine add/edit/fire now that they elect the owner lazily.
    monkeypatch.setattr(bots_registry, "sync_wake", lambda: None)
    bots_registry.reset_for_tests()
    yield
    bots_registry.reset_for_tests()


@pytest.fixture(autouse=True)
def _no_real_claude_config_writes(tmp_path_factory, monkeypatch):
    """No test may read or write the DEVELOPER's own ~/.claude.

    Sibling of `_no_real_workbench_skills_clone` above and reachable the same
    way: the canvas kick now also calls `skill_plugin.retire_legacy_fused_plugin`,
    which rewrites `enabledPlugins` in settings.json, and several tests POST
    /api/canvases/clone or /api/canvases/sync/start. Unredirected, a test run
    would silently disable a plugin in the config of whoever ran it — the suite
    reaching out and changing the machine, which is worse than the network clone
    this fixture is modelled on.

    `claude_config.lib` resolves these from the env ONCE at import (deliberately:
    they are process constants), so setting CLAUDE_DIR here would be too late.
    Every path derived at import is repointed instead — miss one and that one
    file is still the real one.

    Session-scoped tmp dir, function-scoped patch: the point is "not the real
    home", not isolation between tests, and the tests that actually care about
    the contents bring their own dir (this file's `claude_home`,
    test_claude_config_api's `claude_dir`), whose patch is applied after this one
    and therefore wins.
    """
    from fused_render.claude_config import lib

    root = tmp_path_factory.mktemp("claude-home-guard")
    monkeypatch.setattr(lib, "CLAUDE_DIR", str(root))
    monkeypatch.setattr(lib, "SETTINGS_PATH", str(root / "settings.json"))
    monkeypatch.setattr(lib, "INSTALLED_PLUGINS_PATH",
                        str(root / "plugins" / "installed_plugins.json"))
    monkeypatch.setattr(lib, "KNOWN_MARKETPLACES_PATH",
                        str(root / "plugins" / "known_marketplaces.json"))
    monkeypatch.setattr(lib, "MARKETPLACES_DIR", str(root / "plugins" / "marketplaces"))
    monkeypatch.setattr(lib, "_LOCK_PATH", str(root / ".config-ui.lock"))


@pytest.fixture(autouse=True)
def _no_real_user_plugin_sync(monkeypatch):
    """No test may run `user_plugin.start()` for real.

    `create_app` kicks it off the STARTUP event (server/app.py), so every
    `with TestClient(create_app(...))` in the suite reaches it — and nothing in
    the suite blocks it: the per-run FUSED_RENDER_HOME has no `user-plugin.json`
    stamp, so the rate limit says "go". Left alone this runs the REAL `claude`
    CLI on a daemon thread: `plugin marketplace add fusedio/fused-render` then
    `plugin install`, each with a 120s timeout, cloning this repo for a ~152MB
    footprint — the network-dependence and slowdown are the same class of harm
    as `_no_real_workbench_skills_clone` above, on the same trigger.

    The redirect fixtures (`_no_real_claude_config_writes`,
    `_isolate_appenv_contract_vars`) are not enough by themselves: they move
    WHERE the config lives, but the thread they'd redirect is never joined —
    `start()` fires it and returns immediately, so it outlives this fixture's
    own `monkeypatch` teardown just as easily as it outlives theirs. Once
    `_no_real_claude_config_writes` restores `lib.SETTINGS_PATH` to the next
    test's throwaway dir (or, worse, once the whole session ends and nothing
    restores it at all), a still-running thread from THIS test resolves
    `lib.CLAUDE_DIR` fresh and can land on the DEVELOPER'S REAL `~/.claude`. The
    only sound boundary is stopping the spawn itself, same reasoning as
    `_no_schedule_loop_thread` above.

    Flips the module's OWN once-per-process flag rather than stubbing `start`
    itself: `start()` already refuses to spawn a second time once `_started` is
    True, so presetting it makes every call in this suite a no-op through the
    function's real guard, not a patched-around one. That distinction matters
    because `tests/test_user_plugin.py::test_start_runs_once_per_process` is
    the one place ABOUT `start()` — it calls the REAL function and only fakes
    `sync_user_plugin`, and it flips `_started` back to False itself as its
    first line. That later `monkeypatch.setattr` wins over this fixture's
    earlier one on the very same attribute, the identical escape hatch
    `_no_real_workbench_skills_clone` and friends rely on ("the test body wins
    over the fixture") — so that one test still exercises the real dedup logic,
    while every other test in the suite, which never touches `_started`, gets
    the no-op."""
    from fused_render import user_plugin

    monkeypatch.setattr(user_plugin, "_started", True)


@pytest.fixture(autouse=True)
def _no_legacy_mounts_cleanup(monkeypatch):
    """The lifespan startup hook fires the one-time upgrade shim (legacy_mounts_cleanup) on a
    daemon thread; it must never run against a test's environment. The tests
    ABOUT the shim call `legacy_mounts_cleanup.run(...)` directly with fakes."""
    from fused_render import legacy_mounts_cleanup

    monkeypatch.setattr(legacy_mounts_cleanup, "start_background", lambda: None)


@pytest.fixture(autouse=True)
def _no_startup_index_scan(monkeypatch):
    """`create_app` schedules a background scan of the user's HOME dir.

    Same hazard as the background threads above, one step worse: a test that runs
    the lifespan (`with TestClient(create_app(...))`) would spawn a detached
    worker that walks the developer's real home directory and writes an index
    — outliving the test, and pointed at whatever FUSED_RENDER_HOME happened
    to be current when the spawn landed.

    The tests that are ABOUT the scheduler call `run_startup_scan()` directly
    with their own config (tests/test_index_api.py)."""
    from fused_render.server.routers import index as index_routes

    async def _skip(start_dir=None):
        return None

    monkeypatch.setattr(index_routes, "startup_scan", _skip)
    # The same hook also warms the home page's search corpus on a detached
    # thread. Harmless to the index, but it sweeps `git check-ignore` over the
    # developer's real home and outlives the test that spawned it — so it goes
    # too. Its own tests call `run_startup_warm()` directly.
    monkeypatch.setattr(index_routes, "startup_warm", lambda: None)
    # ...and the combined scan+warm thread the non-low-impact hook now starts.
    monkeypatch.setattr(index_routes, "start_startup_scan_and_warm",
                        lambda start_dir=None: None)
    # Same hazard by a second door: GET /api/fs/list notes the folder for the
    # index freshness check (scan-incremental.md §5), which runs on a background
    # thread and can call runner.start. A test listing any path under the
    # developer's real home would therefore spawn a detached whole-home scan —
    # a leaked thread that outlives the test and reads whatever
    # FUSED_RENDER_HOME has moved on to, exactly as above.
    #
    # The tests that are ABOUT the check call `_run_freshness_check` /
    # `freshness.note_folder_opened` directly with their own config
    # (tests/test_index_api.py, tests/test_index_freshness.py).
    monkeypatch.setattr(index_routes, "note_folder_opened", lambda path: False)
    # ...and by a third: every /api/fs mutation tells the index which folder it
    # changed (server/index_touch.py), which arms a timer thread that calls
    # runner.start. A test that renames a file anywhere would therefore spawn a
    # detached scan of that folder a second and a half later — after the test
    # has finished and its tmp home has gone.
    #
    # The tests that are ABOUT it drive `RescanQueue` directly with injected
    # deps (tests/test_index_touch.py).
    from fused_render.server import fs_mutate

    monkeypatch.setattr(fs_mutate, "note_index_mutation", lambda *paths: None)
    # The ranked route caches the folded run listing for a beat, so that one
    # question is not re-asked on every keystroke (routers/index._live_runs).
    # It is module-global and keyed on nothing, so without this a test's runs
    # leak into the next test's answer for a second — which is longer than a
    # test takes.
    index_routes._forget_runs()


@pytest.fixture(autouse=True)
def _no_startup_engine_warm(monkeypatch):
    """Neutralize create_app's fused-engine warm daemon in tests (same leaked-thread
    hazard as the index fixtures above; it leaks os.scandir into test_index_scan)."""
    from fused_render import engine

    monkeypatch.setattr(engine, "warm_in_background", lambda: None)
    engine._available_cached = None
    yield
    engine._available_cached = None


@pytest.fixture(autouse=True)
def _no_startup_marketplace_blocks(monkeypatch):
    """Neutralize create_app's Marketplace block-list check (`_startup_marketplace_blocks`
    -> `contrib.blocks.startup`), same leaked-thread hazard as the fixtures above.

    It runs once per worker process (`blocks._started`), on a daemon thread
    that calls `httpx.get` for the block list. Whatever test is running when
    that thread gets there catches the request in its own patched `httpx.get`.
    On CI that test was tests/test_hub_models.py, whose Hub fakes saw the
    blocklist URL as their first call ("a guarded size lookup still reached the
    Hub", `'limit=10' in '...marketplace_blocklist.json'`). No test asserts
    the thread starts; the block-list tests call `refresh`/`enforce_all`
    directly."""
    from fused_render.contrib import blocks

    monkeypatch.setattr(blocks, "startup", lambda: False)


@pytest.fixture(autouse=True)
def _no_remote_index_ingest_thread(monkeypatch):
    """No test may start the `fused-asset` bucket index ingest (remote_index.py).

    Two paths reach it: PUT /api/prefs with `canvases_enabled: True`
    (prefs.put_prefs' side effect, which test_shell_prefs drives) and the
    `_startup_remote_index` hook of any lifespan entered with the flag on. Both
    end in `start_background`, a daemon thread that downloads the real index
    over `urllib` and writes it under whatever FUSED_RENDER_HOME is current
    when it gets there — the same leaked-thread hazard as the fixtures above.
    `startup_check` calls `start_background` by module global, so this one
    patch covers both. Tests that are ABOUT the ingest call `ingest()`
    directly, or re-patch this in the test body."""
    from fused_render import remote_index

    monkeypatch.setattr(remote_index, "start_background", lambda reason: False)


@pytest.fixture(autouse=True)
def _no_contrib_sweep_thread(monkeypatch):
    """Neutralize create_app's contrib sweep (`_startup_contrib_sweep` ->
    `contrib.refresh.start`), the other way the block list leaks out of a
    lifespan.

    The thread lives for the worker process and, SWEEP_FIRST_S after the
    first lifespan entered, ticks `blocks.sweep_tick` -> `refresh(force=True)`
    -> `httpx.get` for the block list. Whatever test is running then catches
    the request in its own patched `httpx.get`; on CI that was
    tests/test_hub_models.py (`'search=...' in '...marketplace_blocklist.json'`).
    The sweep's tests call `sweep_once`/`sweep_tick` directly, never the thread."""
    from fused_render.contrib import refresh

    monkeypatch.setattr(refresh, "start", lambda: None)


@pytest.fixture(scope="session", autouse=True)
def _no_real_github():
    """No test may run the real `gh` (contrib/gh.py's `_spawn_gh`, the one
    place the contribution loop spawns it).

    The per-thread fixtures above keep finding the same leak one thread at a
    time: contrib's job, classify, inbox and merge threads all end in
    `_Real._api` -> `_spawn_gh` when `FUSED_RENDER_CONTRIB_FAKE_GH` is unset,
    and outlive the test that started them. On CI the runner HAS a `gh` on
    PATH, so such a thread ran real `gh api` mid-way through
    test_index_runner, whose global `subprocess.Popen` fake caught the two
    calls (`assert 3 == 1`); on a developer machine it would hit GitHub as
    the developer. Guarded at the spawn, for the whole session (a leaked
    thread fires between tests too), answering what an unauthenticated `gh`
    answers: exit 4, signed out. Tests that need GitHub use the fake."""
    from fused_render.contrib import gh

    real = gh._spawn_gh

    def signed_out(cmd, stdin_text, timeout):
        return subprocess.CompletedProcess(
            cmd, 4, stdout="",
            stderr="To get started with GitHub CLI, please run:  gh auth login\n")

    gh._spawn_gh = signed_out
    yield
    gh._spawn_gh = real


@pytest.fixture(autouse=True)
def _no_ai_idle_reaper_thread(monkeypatch):
    """`supervisor._start_resident` starts the AI idle-unload reaper thread
    (SPEC AI-13, D414) the moment any local model becomes resident; no test
    may let it run.

    Same hazard as `_no_schedule_loop_thread`/
    `_no_startup_index_scan` above, same root cause: `supervisor.start_reaper()`
    is reached from `_start_resident`, which plenty of AI tests call directly
    (never through a lifespan), so letting it run spawns a daemon that is
    never joined and ticks every `_REAPER_TICK_S` for the REST OF THE WORKER
    PROCESS, calling
    `prefs.effective_ai_idle_unload_minutes()` -> `read_prefs()`, which reads
    `FUSED_RENDER_HOME` AFRESH on every tick. A later test's tmp home is
    whatever is current when a tick lands, not the one that started the
    thread — confirmed directly (a standalone repro before this fixture
    existed: a thread started against one `FUSED_RENDER_HOME` keeps opening
    `prefs.json` under whatever a LATER, unrelated `FUSED_RENDER_HOME` has
    moved on to, for as long as the process lives).

    In real usage this is exactly right — `create_app()` runs once per process,
    so the reaper SHOULD outlive the app for the process's whole life — and
    that is also why this is fixed the same way as its three siblings, at the
    test boundary, rather than by giving the thread a shutdown-time stop: there
    is nothing to stop in production, only a thread this SUITE spawns hundreds
    of times in one process.

    No test asserts `start_reaper` spawns a thread; the tests that are ABOUT
    the reaper (`tests/test_ai_runtime.py`) drive `reap_idle(now)` /
    `idle_workers(now)` directly with a synthetic clock, never the thread."""
    from fused_render.ai import supervisor

    monkeypatch.setattr(supervisor, "start_reaper", lambda: None)


@pytest.fixture(autouse=True)
def _no_duties_waiter_thread(monkeypatch):
    """No test may start the real machine-duties waiter thread.

    `routers/tasks.py`'s `_ensure_duties()` dependency runs on EVERY
    `/api/tasks*` request, so any test that hits that router through a real
    `TestClient` calls `queue_manager.ensure_duties_waiter()` — and unlike
    `schedule.start()`/`tasks_watch.start()` (already no-op'd by
    `_no_schedule_loop_thread`/`_no_tasks_watch_thread` above), the waiter's
    OWN first step, `tasks_store.acquire_lease_blocking`, does real
    filesystem I/O (opening `STATE_DIR`'s lease file) before either of those
    ever runs — so patching them is not enough. Same hazard as
    `_no_ai_idle_reaper_thread` just above, same root cause: a leaked daemon
    thread, never joined, reaching `STATE_DIR` afresh on its own schedule
    reads whatever test's `tmp_path` is current (or, once that test's
    `monkeypatch` has unwound, a `STATE_DIR` that no longer exists at all) —
    confirmed directly, a `FileNotFoundError` inside the thread surfaced by
    pytest as an unhandled-thread-exception warning before this fixture
    existed.

    No test asserts `ensure_duties_waiter` spawns a real thread through the
    router; the tests that are ABOUT it (`tests/test_queue_manager.py`) call
    the REAL function directly, captured at import before this fixture
    replaces it, and join every thread they start with a timeout."""
    from fused_render import queue_manager

    monkeypatch.setattr(queue_manager, "ensure_duties_waiter", lambda: None)


@pytest.fixture(autouse=True)
def _no_ai_hardware_refresh_thread(monkeypatch):
    """`create_app` starts the background GPU/VRAM-detection thread
    (`supervisor.start_hardware_refresh`, SPEC AI-18, D519); no test may let
    it run.

    Same hazard, same fix, as `_no_ai_idle_reaper_thread` immediately above:
    the thread fires one probe immediately and then sleeps
    `_HARDWARE_REFRESH_INTERVAL_S` (hours) — the immediate probe alone is
    enough to matter here, since `hw_detect.detect_hardware` spawns REAL
    subprocesses (`nvidia-smi`, `rocm-smi`, `sysctl`) and
    writes `~/.fused-render/ai_hardware.json` under whatever
    `FUSED_RENDER_HOME` happens to be current when the daemon thread gets
    scheduled — not necessarily the tmp home of the test that triggered
    `create_app`, for the identical race the reaper fixture's docstring
    demonstrates. A suite that let this run would also be spawning a real
    `nvidia-smi`/`rocm-smi` process per `TestClient` on any
    machine that has one, which is both slow and a false positive waiting to
    happen in CI.

    No test asserts `start_hardware_refresh` spawns a thread; the test that
    is ABOUT the probe cycle (`tests/test_ai_supervisor_hardware_refresh.py`)
    drives `_hardware_refresh_tick()` directly, never the thread — matching
    how `reap_idle`/`idle_workers` are tested above."""
    from fused_render.ai import supervisor

    monkeypatch.setattr(supervisor, "start_hardware_refresh", lambda: None)


@pytest.fixture(autouse=True)
def _no_ai_hub_metadata_refresh_thread(monkeypatch):
    """`create_app` starts the background Hub-metadata-warming thread
    (`supervisor.start_hub_metadata_refresh`, code review finding 1 on top
    of SPEC AI-17); no test may let it run.

    Same hazard, same fix, as `_no_ai_hardware_refresh_thread` immediately
    above: the thread fires one sweep of `catalog.all_suggested_ids()`
    immediately, and each id can be a REAL `urllib` fetch to
    `huggingface.co` (`hub_metadata._fetch_raw`, unmonkeypatched here) under
    whatever `FUSED_RENDER_HOME` happens to be current when the daemon
    thread gets scheduled — the identical race the two fixtures above
    already demonstrate, and here it would also mean this whole SUITE
    reaching the real network once per `TestClient` construction.

    No test asserts `start_hub_metadata_refresh` spawns a thread; the test
    that is ABOUT the sweep (`tests/test_ai_supervisor_hub_metadata_refresh.py`)
    drives `_hub_metadata_refresh_tick()` directly, never the thread —
    matching how the reaper/hardware-refresh siblings are tested above."""
    from fused_render.ai import supervisor

    monkeypatch.setattr(supervisor, "start_hub_metadata_refresh", lambda: None)


@pytest.fixture(autouse=True)
def _no_ai_hub_catalog_refresh_thread(monkeypatch):
    """`create_app` also starts the daily hub-catalog delta-refresh thread
    (`supervisor.start_hub_catalog_refresh`, SPEC docs/HUB_CATALOG_SPEC.md
    item 4); no test may let it run.

    Same hazard, same fix, as its two siblings immediately above: the thread
    fires one sweep immediately, and a sweep can call
    `hub_catalog_builder.refresh_capability_pool_delta`, which makes REAL
    `httpx.get` calls against the Hub, under whatever `FUSED_RENDER_HOME`
    happens to be current when the daemon thread gets scheduled — the same
    race the hardware/hub-metadata fixtures already guard against.

    No test asserts `start_hub_catalog_refresh` spawns a thread; the test
    that is ABOUT the sweep (`tests/test_ai_supervisor_hub_catalog_refresh.py`)
    drives `_hub_catalog_refresh_tick()` directly, never the thread."""
    from fused_render.ai import supervisor

    monkeypatch.setattr(supervisor, "start_hub_catalog_refresh", lambda: None)


@pytest.fixture(autouse=True)
def _no_hub_catalog_background_build(monkeypatch):
    """`api_hub_search` (hub_models.py, SPEC docs/HUB_CATALOG_SPEC.md item 3)
    fires `hub_catalog_builder.ensure_build_started(capability)` on every
    request that falls back to the live path with a `capability` set — a
    background daemon thread that pages the REAL Hub via its own `httpx.get`
    calls (not `hub_models._get`/`_fetch`). Any test that monkeypatches
    `httpx.get` to assert call counts or URL params on the live path (the
    large majority of `test_hub_models.py`) would otherwise have its fake
    invoked a second, racy, unbounded-timing time from a thread the test
    never asked for and cannot join — the exact hazard the hardware/
    hub-metadata refresh fixtures above already guard against, here for a
    build triggered per-REQUEST rather than at startup.

    Tests that are ABOUT the builder (`tests/test_ai_hub_catalog_builder.py`,
    the catalog-path tests in `test_hub_models.py`) call
    `hub_catalog_builder.ensure_build_started`/`build_capability_pool`
    directly, never through a search request — and this patches only the
    NAME `hub_models` bound at import (`from fused_render.ai import
    hub_catalog_builder`), not the real module object, so a test calling the
    real module's `ensure_build_started` directly is untouched by this."""
    from fused_render.server.routers import hub_models

    monkeypatch.setattr(hub_models, "hub_catalog_builder",
                        types.SimpleNamespace(
                            ensure_build_started=lambda *a, **k: False,
                            build_status=lambda *a, **k: {
                                "state": "none", "pagesDone": None,
                                "startedAt": None, "blockedUntil": None}))


@pytest.fixture(scope="session", autouse=True)
def _real_core_templates_stay_untouched():
    """Fail the session loudly if it restaged the developer's REAL core templates.

    The redirect at the top of this file only holds while FUSED_RENDER_HOME
    keeps pointing at the throwaway dir. One import proved able to undo it for
    the whole worker: `fused_render.supervisor.__main__`'s module body applies
    the desktop env (self_environment), repointing FUSED_RENDER_HOME at the real
    ~/.fused-render — after which every later ensure_core_templates() call wiped
    and restaged the user's ~/.fused-render/.core-templates with this checkout's
    tree, and env installs built venvs in the real home. test_supervisor_shutdown
    now restores the env around that import; this guard is the net for the next
    leak of the same class, turning silent corruption into a named failure.

    Skipped when the caller deliberately pointed FUSED_RENDER_HOME at the real
    home (the docstring above allows that), since staging there is then intended.
    """
    real_home = os.path.realpath(os.path.expanduser("~/.fused-render"))
    marker = os.path.join(real_home, ".core-templates", ".version")
    if os.path.realpath(os.environ.get("FUSED_RENDER_HOME", "")) == real_home:
        yield
        return

    def snapshot():
        try:
            with open(marker, encoding="utf-8") as f:
                return f.read()
        except OSError:
            return None

    before = snapshot()
    yield
    after = snapshot()
    if after != before:
        pytest.fail(
            f"this test session changed the REAL staged core templates "
            f"({marker}: {before!r} -> {after!r}). Some test escaped the "
            f"FUSED_RENDER_HOME redirect — a process resolved home_dir() to the "
            f"real ~/.fused-render and restaged it with this checkout's "
            f"templates.", pytrace=False)


@pytest.fixture(autouse=True)
def _no_engine_warm(monkeypatch):
    """`/api/config` and `run_python` call `engine.ensure_warm()`, which would
    cold-import fused and prime interpreters in every test that loads the shell.
    Mark it already started; the tests ABOUT it reset the flag."""
    from fused_render import engine

    monkeypatch.setattr(engine, "_warm_started", True)


@pytest.fixture(autouse=True)
def _no_cursor_warm_spares(monkeypatch):
    """No test starts a Cursor warm spare (`agent._prewarm_cursor`, fired by
    `_defaults`) by accident: it spawns a host process. The spare tests turn
    it back on for themselves (`FUSED_CURSOR_PREWARM=1`)."""
    monkeypatch.setenv("FUSED_CURSOR_PREWARM", "0")
