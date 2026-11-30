"""Process-wide setup the server needs on Windows, done once at an entry point.

Three things, each a no-op anywhere else (every function takes the facts it
depends on as arguments, so the Windows decisions are unit-tested on Linux):

1. **UTF-8 for every child.** `PYTHONUTF8=1` goes into `os.environ` unless the
   user chose a value, so every Python the server spawns (run workers, template
   backends, installers, the agents' hosts) reads and writes UTF-8 instead of
   the machine's ANSI code page.

2. **UTF-8 for the server itself.** UTF-8 mode is fixed when the interpreter
   starts, so a server started without it (`pip install fused-render`, then
   `fused-render serve`) is started again with `-X utf8` and this process just
   waits for it and passes its exit code on. The packaged app starts its
   server in UTF-8 mode to begin with and never takes this path. The second
   process sits in a kill-on-close Job Object, so killing the first one (Task
   Manager, a script's `kill`) cannot leave the real server behind holding the
   port. `FUSED_RENDER_UTF8_REEXEC=0` turns the restart off.

3. **No console windows.** A server with no console of its own (the desktop
   app's) would make Windows open a console window for every console program
   it starts: git, uv, node, taskkill. `install_no_window_policy` makes
   `CREATE_NO_WINDOW` the default for this process's spawns, as the removed
   Windows build did (`windows_process.py`, D1359).

This module is the Windows half of the entry points (`cli.main`); feature code
never imports it.
"""
from __future__ import annotations

import os
import subprocess
import sys

from fused_render import _platform

UTF8_REEXEC_ENV = "FUSED_RENDER_UTF8_REEXEC"
DESKTOP_INSTANCE_ENV = "FUSED_RENDER_DESKTOP_INSTANCE_ID"

_CREATE_NO_WINDOW = 0x08000000
_OWN_CONSOLE_FLAGS = 0x00000008 | 0x00000010  # DETACHED_PROCESS | CREATE_NEW_CONSOLE


def utf8_reexec_argv(*, windows: bool, utf8_mode: int, env, executable: str,
                     orig_argv: list[str]) -> list[str] | None:
    """The command that restarts this interpreter in UTF-8 mode, or None when
    no restart is wanted: not Windows, already in UTF-8 mode, the user set
    `PYTHONUTF8` themselves (either way: `0` is a choice too), or the restart
    is switched off.

    Built from `sys.orig_argv` so the restart is the same invocation whatever
    it was: `python -m fused_render.cli serve`, pip's `fused-render.exe`
    launcher (which runs `python fused-render.exe ...`), interpreter flags
    included."""
    if not windows or utf8_mode:
        return None
    if env.get("PYTHONUTF8") or env.get(UTF8_REEXEC_ENV, "1") == "0":
        return None
    if not executable or len(orig_argv) < 2:
        return None
    return [executable, "-X", "utf8", *orig_argv[1:]]


def _kill_on_close_job(process_handle: int):
    """Put the process behind `process_handle` in a new Job Object that kills
    its members when the last handle to the job closes, i.e. when THIS process
    ends for any reason. Returns the job handle (keep it referenced), or None
    when the job could not be set up. Real Windows only."""
    import ctypes

    k = ctypes.WinDLL("kernel32", use_last_error=True)  # type: ignore[attr-defined]
    handle = ctypes.c_void_p

    class BASIC(ctypes.Structure):
        _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64),
                    ("PerJobUserTimeLimit", ctypes.c_int64),
                    ("LimitFlags", ctypes.c_uint32),
                    ("MinimumWorkingSetSize", ctypes.c_size_t),
                    ("MaximumWorkingSetSize", ctypes.c_size_t),
                    ("ActiveProcessLimit", ctypes.c_uint32),
                    ("Affinity", ctypes.c_size_t),
                    ("PriorityClass", ctypes.c_uint32),
                    ("SchedulingClass", ctypes.c_uint32)]

    class IO_COUNTERS(ctypes.Structure):
        _fields_ = [(name, ctypes.c_uint64) for name in (
            "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
            "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

    class EXTENDED(ctypes.Structure):
        _fields_ = [("BasicLimitInformation", BASIC), ("IoInfo", IO_COUNTERS),
                    ("ProcessMemoryLimit", ctypes.c_size_t),
                    ("JobMemoryLimit", ctypes.c_size_t),
                    ("PeakProcessMemoryUsed", ctypes.c_size_t),
                    ("PeakJobMemoryUsed", ctypes.c_size_t)]

    k.CreateJobObjectW.argtypes, k.CreateJobObjectW.restype = [ctypes.c_void_p, ctypes.c_wchar_p], handle
    k.SetInformationJobObject.argtypes = [handle, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
    k.SetInformationJobObject.restype = ctypes.c_int
    k.AssignProcessToJobObject.argtypes = [handle, handle]
    k.AssignProcessToJobObject.restype = ctypes.c_int
    k.CloseHandle.argtypes, k.CloseHandle.restype = [handle], ctypes.c_int

    job = k.CreateJobObjectW(None, None)
    if not job:
        return None
    info = EXTENDED()
    info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    ok = (k.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info))  # ExtendedLimitInformation
          and k.AssignProcessToJobObject(job, int(process_handle)))
    if not ok:
        k.CloseHandle(job)
        return None
    return job


def run_in_utf8_mode(argv: list[str], *, env=None, popen=subprocess.Popen,
                     make_job=_kill_on_close_job) -> int | None:
    """Run `argv` (from `utf8_reexec_argv`) as this process's stand-in and
    return its exit code; None when it could not be started, in which case the
    caller carries on in this process as if nothing had been tried.

    The child inherits the console and the standard handles. Ctrl-C reaches
    both processes; this one ignores it and keeps waiting, so the server's own
    shutdown decides the exit code."""
    env = dict(os.environ if env is None else env)
    env["PYTHONUTF8"] = "1"
    try:
        child = popen(argv, env=env)
    except OSError:
        return None
    job = None
    try:
        job = make_job(child._handle)  # noqa: SLF001 - the Win32 process handle
    except Exception:  # noqa: BLE001 - the job is a safety net, never a blocker
        job = None
    while True:
        try:
            code = child.wait()
            break
        except KeyboardInterrupt:
            continue
    del job  # held until here on purpose: closing it kills the job's members
    return code


def no_window_wanted(*, windows: bool, env, has_console_window) -> bool:
    """Should this process hide the consoles of what it spawns? Yes for the
    desktop app's server, and for any server that has no console window of its
    own. A server in a terminal keeps sharing it with its children."""
    if not windows:
        return False
    if DESKTOP_INSTANCE_ENV in env:
        return True
    try:
        return not has_console_window()
    except Exception:  # noqa: BLE001 - cannot tell: leave spawns as they are
        return False


def install_no_window_policy(popen_class=subprocess.Popen) -> bool:
    """Make `CREATE_NO_WINDOW` the default creation flag of `popen_class`.
    A spawn that asks for a console arrangement of its own
    (`DETACHED_PROCESS`, `CREATE_NEW_CONSOLE`) is left alone: the flags
    exclude each other. Idempotent; True when the policy is in place."""
    original = popen_class.__init__
    if getattr(original, "_fused_render_no_window", False):
        return True

    def init(self, *args, **kwargs):
        flags = kwargs.get("creationflags", 0) or 0
        if not flags & _OWN_CONSOLE_FLAGS:
            kwargs["creationflags"] = flags | _CREATE_NO_WINDOW
        original(self, *args, **kwargs)

    init._fused_render_no_window = True  # type: ignore[attr-defined]
    popen_class.__init__ = init
    return True


def _reconfigure_stdio() -> None:
    """Never die printing: a path or a log line with a character the console
    code page lacks is replaced, not raised as UnicodeEncodeError."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="backslashreplace")  # type: ignore[union-attr]
        except Exception:  # noqa: BLE001 - a replaced or closed stream: nothing to fix
            pass


def prepare(*, long_running: bool) -> None:
    """Entry-point setup; call first thing in `main()`, on Windows only.

    `long_running` (serve, open) allows the UTF-8 restart; the short commands
    that only print (`calls`, `diagnose`) are not worth a second interpreter.
    When the restart happens this function does not return: it exits with the
    stand-in's code."""
    if long_running:
        argv = utf8_reexec_argv(windows=_platform.IS_WINDOWS, utf8_mode=sys.flags.utf8_mode,
                                env=os.environ, executable=sys.executable,
                                orig_argv=list(getattr(sys, "orig_argv", [])))
        if argv is not None:
            code = run_in_utf8_mode(argv)
            if code is not None:
                raise SystemExit(code)
    # After the restart decision, which reads whether the USER set PYTHONUTF8.
    _platform.utf8_child_env()
    _reconfigure_stdio()
    if no_window_wanted(windows=_platform.IS_WINDOWS, env=os.environ,
                        has_console_window=lambda: _platform._mod._win32().has_console_window()):
        install_no_window_policy()
