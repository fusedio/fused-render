"""The supervised process tree on Windows: a Job Object.

Closing the last handle to the job — including the kernel closing it when this
process dies (`taskkill /F`, a crash) — kills everything in it
(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE). That is the no-orphans guarantee. Three
things keep it true:

1. The `Job` is owned by `supervisor.run()`'s frame for the supervisor's whole
   life and closed explicitly; nothing relies on garbage collection.
2. The job handle is not inheritable, so a child cannot keep the job alive past
   the supervisor's death.
3. The child is created suspended and resumed only after it is in the job, so
   it cannot start a grandchild outside it.

The job also sets JOB_OBJECT_LIMIT_BREAKAWAY_OK. A process inside the tree may
then start one that is deliberately NOT part of it, by asking for it
(`spawn_breakaway`): the installer during an update, the successor during a
relaunch. Nothing leaves the job without asking.
"""
from __future__ import annotations

import os
import subprocess
from pathlib import Path

# The stripped interpreter-identity vars are platform-neutral and single-sourced
# in supervisor.paths; import the tuple rather than keep a second copy in sync.
from fused_render.supervisor.paths import STRIPPED_ENV_VARS
from fused_render.supervisor._win32 import _api

# Process creation flags, spelled out: the `subprocess.CREATE_*` constants
# exist only on Windows and this module is imported (and tested) elsewhere.
CREATE_SUSPENDED = 0x0000_0004
CREATE_NEW_PROCESS_GROUP = 0x0000_0200
CREATE_BREAKAWAY_FROM_JOB = 0x0100_0000
CREATE_NO_WINDOW = 0x0800_0000

JOB_LIMIT_FLAGS = _api.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | _api.JOB_OBJECT_LIMIT_BREAKAWAY_OK

_STARTF_USESHOWWINDOW = 0x1
_SW_HIDE = 0


def environment_block(
    overrides: dict[str, str] | None, base: dict[str, str] | None = None
) -> dict[str, str]:
    """Complete child environment: `base` (default: this process's), minus the
    Python interpreter-identity vars (a child interpreter must not inherit ITS
    parent's home/path), plus `overrides`. Names are case-insensitive on
    Windows, so an override replaces a differently-cased inherited name
    instead of sitting beside it; the override's spelling wins."""
    values: dict[str, tuple[str, str]] = {
        name.upper(): (name, value)
        for name, value in (os.environ if base is None else base).items()
    }
    for name in STRIPPED_ENV_VARS:
        values.pop(name, None)
    for name, value in (overrides or {}).items():
        values[name.upper()] = (name, value)
    return {name: value for name, value in values.values()}


def spawn_breakaway(argv, *, cwd=None, env=None, popen=None):
    """Start `argv` as a process that OUTLIVES the supervisor's Job Object, and
    return its `Popen`.

    For the two children that must survive the app shutting down: the
    installer during an update and the successor during a relaunch. Without
    this, a process started from inside the supervised tree (the server, or
    anything under it) is in the job and dies with it.

    Safe to call from any process. Outside a job the breakaway flag has no
    effect. Inside a job that forbids breakaway (not ours: someone else's,
    e.g. a CI runner's) Windows refuses the flag with ERROR_ACCESS_DENIED, so
    the spawn is retried without it: the child then stays in that outer job,
    which is the best available.

    No console window, no inherited standard handles, its own process group
    (so a Ctrl-C aimed at the parent's group does not reach it). `popen` is
    injectable for tests.
    """
    if popen is None:
        popen = subprocess.Popen
    flags = CREATE_BREAKAWAY_FROM_JOB | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW
    kwargs = dict(
        cwd=cwd,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        close_fds=True,
    )
    try:
        return popen(list(argv), creationflags=flags, **kwargs)
    except PermissionError:
        return popen(list(argv), creationflags=flags & ~CREATE_BREAKAWAY_FROM_JOB, **kwargs)


class SupervisedProcess:
    """Waitable handle over the spawned child: the surface core.py depends
    on (`.wait(ms)`, `.id`)."""

    def __init__(self, popen: "subprocess.Popen"):
        self._popen = popen
        self.id = popen.pid

    def wait(self, timeout_ms: int) -> bool:
        """True iff the process has exited within `timeout_ms` (0 polls)."""
        try:
            self._popen.wait(timeout=timeout_ms / 1000.0)
            return True
        except subprocess.TimeoutExpired:
            return False


class Job:
    def __init__(self):
        # Anonymous: a NAMED job could be opened by another Job() and the two
        # would alias one kernel object.
        self._handle = _api.create_job(JOB_LIMIT_FLAGS)

    def spawn(
        self,
        application: Path,
        arguments: list[str],
        environment: dict[str, str] | None = None,
        output: Path | None = None,
    ) -> SupervisedProcess:
        """Start `application` inside the job. Standard output and error are
        appended to `output`; no console window is created."""
        # PYTHONUTF8 for everything the server starts in turn (the server
        # itself runs `-I`, which ignores it, and gets `-X utf8` from core).
        env = environment_block({"PYTHONUTF8": "1", **(environment or {})})

        startupinfo = subprocess.STARTUPINFO()  # type: ignore[attr-defined]
        startupinfo.dwFlags |= _STARTF_USESHOWWINDOW
        startupinfo.wShowWindow = _SW_HIDE

        log_handle = None
        stdout = subprocess.DEVNULL
        if output is not None:
            output.parent.mkdir(parents=True, exist_ok=True)
            log_handle = open(output, "ab")  # noqa: SIM115 - closed below
            stdout = log_handle
        try:
            popen = subprocess.Popen(
                [str(application), *arguments],
                executable=str(application),
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=stdout,
                stderr=subprocess.STDOUT if log_handle is not None else subprocess.DEVNULL,
                close_fds=True,  # only the three standard handles are inherited
                startupinfo=startupinfo,
                creationflags=CREATE_SUSPENDED | CREATE_NO_WINDOW,
            )
        finally:
            if log_handle is not None:
                log_handle.close()  # the child holds its own handle now

        # Suspended, and not yet in the job. Until both steps below succeed the
        # only safe outcome of a failure is a dead child: left suspended it
        # would leak, resumed outside the job it would be an orphan.
        try:
            process = _api.open_process(
                popen.pid,
                _api.PROCESS_SET_QUOTA | _api.PROCESS_TERMINATE | _api.PROCESS_SUSPEND_RESUME,
            )
            try:
                _api.assign_to_job(self._handle, process)
                _api.resume_process(process)
            finally:
                _api.close_handle(process)
        except BaseException:
            try:
                popen.kill()
            except OSError:
                pass
            raise
        return SupervisedProcess(popen)

    def close(self) -> None:
        """Kill everything the job owns, deterministically, and close it.
        Idempotent. Closing the handle alone would do it (KILL_ON_JOB_CLOSE);
        the explicit terminate makes the kill independent of handle counts."""
        handle, self._handle = self._handle, None
        if handle:
            _api.terminate_job(handle)
            _api.close_handle(handle)

    @property
    def handle(self):
        return self._handle
