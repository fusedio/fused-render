"""Platform seams: advisory file locks, atomic replace, process tree kill,
child-detach flags and liveness probes. Stdlib only, and importing never
raises on any platform.

Not a package: the server reaches it through `fused_render._platform`; the
template backends and `claude_agent/agent.py` (which never import
`fused_render`) load it by path from `templates/shared`.

Everything Windows-only goes through `_win32()`, a small object holding the
kernel32 calls. A test on Linux flips `IS_WINDOWS` and swaps that object for a
fake (`_win32_api = fake`), so the logic above the syscalls runs on any host;
the syscalls themselves are exercised by the real-Windows tests in
`tests/test_platform_windows.py`."""
from __future__ import annotations

import os
import signal
import subprocess
import sys
import time
from typing import Any

IS_WINDOWS = sys.platform == "win32"

try:
    import fcntl
except ImportError:
    fcntl = None  # type: ignore[assignment]

_WIN_LOCK_POLL_S = 0.05

#: Win32 process creation flags, spelled out because `subprocess` only defines
#: them on Windows and the Windows branches must stay importable (and testable)
#: everywhere.
CREATE_NEW_PROCESS_GROUP = 0x00000200
CREATE_NO_WINDOW = 0x08000000
DETACHED_PROCESS = 0x00000008
CREATE_NEW_CONSOLE = 0x00000010

#: Where the Windows lock byte lives: far past the end of any real file, so the
#: (mandatory) byte-range lock never covers data. Readers and writers of the
#: file's contents are unaffected, which is what `flock(2)` callers expect.
_WIN_LOCK_OFFSET = 1 << 40


class _Win32:
    """The kernel32 calls the seam needs, bound once with explicit prototypes
    (a HANDLE is pointer-sized: ctypes' default `int` return truncates it).
    Only ever constructed on Windows."""

    _ERROR_ACCESS_DENIED = 5
    _ERROR_LOCK_VIOLATION = 33
    _ERROR_NOT_LOCKED = 158
    _ERROR_IO_PENDING = 997
    _WAIT_TIMEOUT = 0x102
    _PROCESS_TERMINATE = 0x0001
    _SYNCHRONIZE = 0x00100000
    _PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    _LOCKFILE_FAIL_IMMEDIATELY = 0x1
    _LOCKFILE_EXCLUSIVE_LOCK = 0x2
    _TH32CS_SNAPPROCESS = 0x2

    def __init__(self) -> None:
        import ctypes
        import msvcrt

        self._ct = ctypes
        self._msvcrt = msvcrt
        k = ctypes.WinDLL("kernel32", use_last_error=True)  # type: ignore[attr-defined]
        self._k = k
        handle, dword, bool_ = ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int

        class OVERLAPPED(ctypes.Structure):
            _fields_ = [("Internal", ctypes.c_size_t), ("InternalHigh", ctypes.c_size_t),
                        ("Offset", dword), ("OffsetHigh", dword), ("hEvent", handle)]

        class FILETIME(ctypes.Structure):
            _fields_ = [("low", dword), ("high", dword)]

        class PROCESSENTRY32W(ctypes.Structure):
            _fields_ = [("dwSize", dword), ("cntUsage", dword), ("th32ProcessID", dword),
                        ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", dword),
                        ("cntThreads", dword), ("th32ParentProcessID", dword),
                        ("pcPriClassBase", ctypes.c_long), ("dwFlags", dword),
                        ("szExeFile", ctypes.c_wchar * 260)]

        self._OVERLAPPED, self._FILETIME, self._ENTRY = OVERLAPPED, FILETIME, PROCESSENTRY32W
        self._invalid = ctypes.c_void_p(-1).value
        ov_p, ft_p, pe_p = (ctypes.POINTER(OVERLAPPED), ctypes.POINTER(FILETIME),
                            ctypes.POINTER(PROCESSENTRY32W))
        for name, args, res in (
            ("LockFileEx", [handle, dword, dword, dword, dword, ov_p], bool_),
            ("UnlockFileEx", [handle, dword, dword, dword, ov_p], bool_),
            ("OpenProcess", [dword, bool_, dword], handle),
            ("CloseHandle", [handle], bool_),
            ("WaitForSingleObject", [handle, dword], dword),
            ("TerminateProcess", [handle, ctypes.c_uint], bool_),
            ("GetProcessTimes", [handle, ft_p, ft_p, ft_p, ft_p], bool_),
            ("CreateToolhelp32Snapshot", [dword, dword], handle),
            ("Process32FirstW", [handle, pe_p], bool_),
            ("Process32NextW", [handle, pe_p], bool_),
            ("GetConsoleWindow", [], handle),
        ):
            fn = getattr(k, name)
            fn.argtypes, fn.restype = args, res

    def _overlapped(self) -> Any:
        ov = self._OVERLAPPED()
        ov.Offset = _WIN_LOCK_OFFSET & 0xFFFFFFFF
        ov.OffsetHigh = _WIN_LOCK_OFFSET >> 32
        return ov

    def lock(self, fd: int, exclusive: bool) -> bool:
        """Try once to lock the far byte of `fd`. False when another handle
        holds it; any other failure raises `OSError`."""
        ct = self._ct
        flags = self._LOCKFILE_FAIL_IMMEDIATELY | (self._LOCKFILE_EXCLUSIVE_LOCK if exclusive else 0)
        ov = self._overlapped()
        if self._k.LockFileEx(self._msvcrt.get_osfhandle(fd), flags, 0, 1, 0, ct.byref(ov)):
            return True
        err = ct.get_last_error()
        if err in (self._ERROR_LOCK_VIOLATION, self._ERROR_IO_PENDING):
            return False
        raise ct.WinError(err)

    def unlock(self, fd: int) -> None:
        ct = self._ct
        ov = self._overlapped()
        if not self._k.UnlockFileEx(self._msvcrt.get_osfhandle(fd), 0, 1, 0, ct.byref(ov)):
            err = ct.get_last_error()
            if err != self._ERROR_NOT_LOCKED:  # flock(LOCK_UN) on an unlocked fd is a no-op too
                raise ct.WinError(err)

    def _open(self, access: int, pid: int) -> Any:
        return self._k.OpenProcess(access, False, pid)

    def alive(self, pid: int) -> bool:
        """Is `pid` a running process? One we may not open counts as alive."""
        h = self._open(self._PROCESS_QUERY_LIMITED_INFORMATION | self._SYNCHRONIZE, pid)
        if not h:
            return self._ct.get_last_error() == self._ERROR_ACCESS_DENIED
        try:
            # An exited process whose handle someone still holds opens fine;
            # only a wait tells it from a live one (an exit code of 259 would
            # fool GetExitCodeProcess).
            return self._k.WaitForSingleObject(h, 0) == self._WAIT_TIMEOUT
        finally:
            self._k.CloseHandle(h)

    def created_at(self, pid: int) -> int | None:
        """The process's creation FILETIME, or None when it cannot be opened."""
        h = self._open(self._PROCESS_QUERY_LIMITED_INFORMATION, pid)
        if not h:
            return None
        try:
            ct = self._ct
            made, a, b, c = (self._FILETIME() for _ in range(4))
            if not self._k.GetProcessTimes(h, ct.byref(made), ct.byref(a), ct.byref(b), ct.byref(c)):
                return None
            return (made.high << 32) | made.low
        finally:
            self._k.CloseHandle(h)

    def snapshot(self) -> list[tuple[int, int]]:
        """`[(pid, parent pid)]` for every process, from one toolhelp snapshot.

        Console hosts are left out. A console program started with no window
        gets a `conhost.exe` child of its own, which outlives it for a moment;
        counted as a descendant, it made `kill_tree` on an already-dead pid
        kill "something" and answer True. Nothing here started it, and it
        goes away with the last program on its console."""
        ct = self._ct
        snap = self._k.CreateToolhelp32Snapshot(self._TH32CS_SNAPPROCESS, 0)
        if not snap or snap == self._invalid:
            raise ct.WinError(ct.get_last_error())
        try:
            entry = self._ENTRY()
            entry.dwSize = ct.sizeof(entry)
            out = []
            more = self._k.Process32FirstW(snap, ct.byref(entry))
            while more:
                if entry.szExeFile.lower() != "conhost.exe":
                    out.append((int(entry.th32ProcessID), int(entry.th32ParentProcessID)))
                more = self._k.Process32NextW(snap, ct.byref(entry))
            return out
        finally:
            self._k.CloseHandle(snap)

    def terminate(self, pid: int) -> bool:
        h = self._open(self._PROCESS_TERMINATE, pid)
        if not h:
            return False
        try:
            return bool(self._k.TerminateProcess(h, 1))
        finally:
            self._k.CloseHandle(h)

    def has_console_window(self) -> bool:
        return bool(self._k.GetConsoleWindow())


_win32_api: Any = None


def _win32() -> Any:
    global _win32_api
    if _win32_api is None:
        _win32_api = _Win32()
    return _win32_api


def _fileno(fh: Any) -> int:
    return fh if isinstance(fh, int) else fh.fileno()


def flock(fh: Any, exclusive: bool = True, blocking: bool = True) -> bool:
    """Take an advisory lock on an open file or raw fd. True once held; False
    when `blocking=False` and another open file description holds it.

    POSIX uses `flock(2)`. Windows uses `LockFileEx` on one byte far past the
    end of the file (`_WIN_LOCK_OFFSET`): Windows byte-range locks are
    mandatory, so locking real data would stop every other process reading it;
    a byte nobody reads or writes makes the lock advisory in effect. The file's
    contents stay readable and writable by anyone, the file position is not
    moved, and `exclusive=False` takes a real shared lock. The lock drops when
    the handle closes (or on `funlock`).

    One difference remains: POSIX converts a lock the same handle already
    holds (shared to exclusive, or a repeat); Windows does not, so `funlock`
    first. Nothing in this tree converts."""
    fd = _fileno(fh)
    if not IS_WINDOWS:
        op = fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH
        if not blocking:
            op |= fcntl.LOCK_NB
        try:
            fcntl.flock(fd, op)
        except BlockingIOError:
            return False
        return True
    api = _win32()
    # A blocking LockFileEx cannot be interrupted (Ctrl-C, a thread asked to
    # stop), so a blocking wait polls the fail-immediately form. Only "somebody
    # holds it" reads as held: a bad handle or a read-only volume raises.
    while not api.lock(fd, exclusive):
        if not blocking:
            return False
        time.sleep(_WIN_LOCK_POLL_S)
    return True


def funlock(fh: Any) -> None:
    """Release a lock taken by `flock`."""
    fd = _fileno(fh)
    if not IS_WINDOWS:
        fcntl.flock(fd, fcntl.LOCK_UN)
        return
    _win32().unlock(fd)


#: How long `replace` / `rename` ride out a Windows sharing violation.
_WIN_REPLACE_TIMEOUT_S = 2.0


def _retry_sharing_violation(op: Any, src: Any, dst: Any, timeout: float | None) -> None:
    if timeout is None:
        timeout = _WIN_REPLACE_TIMEOUT_S
    deadline = None
    delay = 0.005
    while True:
        try:
            op(src, dst)
            return
        except PermissionError:
            now = time.monotonic()
            if deadline is None:
                deadline = now + timeout
            elif now >= deadline:
                raise
            time.sleep(delay)
            delay = min(delay * 2, 0.1)


def replace(src: Any, dst: Any, timeout: float | None = None) -> None:
    """`os.replace(src, dst)`: the atomic write's last step.

    POSIX renames over a file that is open elsewhere without complaint, and
    this is exactly `os.replace` there. Windows refuses while any other handle
    holds the target (a reader mid-`json.load`, the search indexer, antivirus):
    `PermissionError`, WinError 5 or 32. Those holders let go within
    milliseconds, so on Windows the replace is retried on a short backoff for
    up to `timeout` seconds (default 2) before the error is raised. A caller
    that leaves a temp file behind on failure still has to clean it up."""
    if not IS_WINDOWS:
        os.replace(src, dst)
        return
    _retry_sharing_violation(os.replace, src, dst, timeout)


def rename(src: Any, dst: Any, timeout: float | None = None) -> None:
    """`os.rename(src, dst)` with `replace`'s Windows retry: moving a
    directory fails there while anything inside it is open, and a scanner
    that just saw the files appear usually is. An existing `dst` still raises
    at once on Windows (`FileExistsError`), as `os.rename` does."""
    if not IS_WINDOWS:
        os.rename(src, dst)
        return
    _retry_sharing_violation(os.rename, src, dst, timeout)


#: `signal.SIGKILL` where it exists; Windows has none, and `kill_tree` there
#: ends the tree outright whatever signal is named.
SIGKILL = getattr(signal, "SIGKILL", signal.SIGTERM)


def _win_descendants(api: Any, pid: int) -> list[int] | None:
    """Every live descendant of `pid`, from one process snapshot; None when
    `pid` itself is gone (or not ours to query).

    Windows never rewrites a parent pid and recycles pids quickly, so a
    "child" only counts when it was created after its parent: without that
    check a recycled pid would adopt a stranger's subtree."""
    born = api.created_at(pid)
    if born is None:
        return None
    children: dict[int, list[int]] = {}
    for child, parent in api.snapshot():
        children.setdefault(parent, []).append(child)
    out: list[int] = []
    seen = {pid, 0}
    stack = [(pid, born)]
    while stack:
        parent, parent_born = stack.pop()
        for child in children.get(parent, ()):
            if child in seen:
                continue
            child_born = api.created_at(child)
            if child_born is None or child_born < parent_born:
                continue
            seen.add(child)
            out.append(child)
            stack.append((child, child_born))
    return out


def _win_kill_tree(pid: int) -> bool:
    try:
        api = _win32()
        descendants = _win_descendants(api, pid)
        if descendants is None:
            return False
        # The root first, so a supervisor cannot respawn what dies under it.
        # Only a RUNNING root counts: one that has exited while someone still
        # holds its handle (a `Popen` just waited on) opens fine, and for a
        # moment after its exit `TerminateProcess` still reports success.
        killed = api.alive(pid) and api.terminate(pid)
        for child in descendants:
            killed = api.terminate(child) or killed
        return bool(killed)
    except Exception:  # noqa: BLE001 - any ctypes surprise falls back to the stock tool
        pass
    try:
        done = subprocess.run(["taskkill", "/T", "/F", "/PID", str(pid)],
                              capture_output=True, timeout=15,
                              creationflags=CREATE_NO_WINDOW)
        return done.returncode == 0
    except (OSError, ValueError, subprocess.SubprocessError):
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            return False
        return True


def kill_tree(pid: int, sig: int | None = None) -> bool:
    """Signal `pid` and what it started (default SIGKILL). True once a signal
    was delivered, False when the process is gone or not ours to signal.

    POSIX signals the whole process group, but only when `pid` leads its own
    (a `start_new_session` child) and that group is not the caller's: a pid
    read from a file may be stale or recycled into the caller's own group, and
    `killpg` on that would take the caller down. Any other pid gets a plain
    single-pid signal; 0, 1 and negative pids (which `kill(2)` reads as whole
    groups) get none, and neither does a pid that is already gone.

    Windows has no signals to speak of, so whatever `sig` says the tree is
    terminated: one process snapshot gives `pid`'s descendants (see
    `_win_descendants`) and each is `TerminateProcess`ed, root first. A
    descendant whose own parent exited before the snapshot is not found; the
    desktop app's kill-on-close Job Object is what catches those. `taskkill
    /T /F` is the fallback if the snapshot cannot be taken."""
    if sig is None:
        sig = SIGKILL
    if not IS_WINDOWS:
        if not _signalable(pid):
            return False
        try:
            group = os.getpgid(pid)
        except ProcessLookupError:
            return False  # gone: a second lookup by number could find a stranger
        except OSError:
            group = None
        try:
            if group == pid and group != _own_group():
                os.killpg(pid, sig)
            else:
                os.kill(pid, sig)
        except OSError:
            return False
        return True
    return _win_kill_tree(pid)


def _signalable(pid: Any) -> bool:
    """A pid `kill(2)` reads as ONE process (POSIX). 0 means "my own process
    group", -1 "every process I may signal" and -N "group N", and 1 is init:
    a pid file that is empty, torn or zeroed must never be turned into any of
    those. Not an int at all is a caller's bug and is refused the same way."""
    return isinstance(pid, int) and not isinstance(pid, bool) and pid > 1


def _own_group() -> int | None:
    try:
        return os.getpgid(0)
    except OSError:
        return None


def kill_group(pid: int, sig: int | None = None) -> bool:
    """`kill_tree` for a child THIS process started with `detach_kwargs()` and
    still holds the `Popen` of: POSIX signals the group `pid` leads without
    asking whether `pid` itself is still there, so what a launcher started is
    reached after the launcher has exited and been reaped. Never for a pid read
    from a file (see `kill_tree`), and never the caller's own group. Windows
    is `kill_tree`: the `Popen`'s handle
    keeps the pid from being recycled, so the snapshot walk stays sound."""
    if sig is None:
        sig = SIGKILL
    if not IS_WINDOWS:
        # Never the caller's own group: a child that has not detached yet (or
        # a pid of 0) names it, and the signal would take the caller down with
        # every sibling it has.
        if not _signalable(pid) or pid == _own_group():
            return False
        try:
            os.killpg(pid, sig)
        except OSError:
            return False
        return True
    return _win_kill_tree(pid)


def detach_kwargs() -> dict[str, Any]:
    """`Popen` kwargs that put the child in its own session / process group, so
    `kill_tree` reaches it and its descendants without touching the parent, and
    a Ctrl-C aimed at the parent's terminal does not reach the child.

    Windows: `CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW`. The child gets a
    console of its own that has no window, so it does not share (or die with)
    the parent's console, nothing flashes on screen, and the console programs
    it starts in turn (git, uv, node) inherit that hidden console instead of
    each opening a visible one, which is what `DETACHED_PROCESS` (no console at
    all) would cause. The two flags must not be combined with
    `DETACHED_PROCESS`."""
    if not IS_WINDOWS:
        return {"start_new_session": True}
    return {"creationflags": CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW}


def self_detach_kwargs() -> dict[str, Any]:
    """`Popen` kwargs for a child that detaches ITSELF with `detach_self()` as
    its first statement, spawned from a process that must not `fork()`.

    POSIX: `start_new_session=True` forces CPython off `posix_spawn` onto
    fork()+exec, and a fork of a server with PROJ loaded dies in its atfork
    handler; so the spawn stays `posix_spawn`-compatible (`close_fds=False`,
    nothing else) and the child calls `setsid` after exec. Windows never forks
    and a process cannot leave its console group after the fact, so there the
    detaching is done at spawn time, exactly as `detach_kwargs()` does."""
    if not IS_WINDOWS:
        return {"close_fds": False}
    return detach_kwargs()


def detach_self() -> None:
    """The child's half of `self_detach_kwargs()`: lead a session of our own
    (POSIX). Already a leader, or Windows (detached at spawn): nothing to do."""
    if hasattr(os, "setsid"):
        try:
            os.setsid()
        except OSError:
            pass


def utf8_child_env(env: Any = None) -> Any:
    """Make Python children read and write UTF-8 on Windows, where an unset
    `PYTHONUTF8` means the legacy ANSI code page for every `open()` and pipe.
    Sets `PYTHONUTF8=1` in `env` (default `os.environ`, so every later child
    inherits it) unless the user already chose a value. No-op elsewhere.
    Returns `env`."""
    if env is None:
        env = os.environ
    if IS_WINDOWS:
        env.setdefault("PYTHONUTF8", "1")
    return env


def probe_pid(pid: int) -> None:
    """The liveness probe `os.kill(pid, 0)` is on POSIX: returns when the
    process exists (even one owned by someone else, as `PermissionError`
    allows), raises `ProcessLookupError` when it is gone. On Windows signal 0
    is `CTRL_C_EVENT`, not a probe, so the process is opened and waited on for
    zero time instead."""
    if not IS_WINDOWS:
        os.kill(pid, 0)
        return
    if pid <= 0 or not _win32().alive(pid):
        raise ProcessLookupError(pid)


def pid_alive(pid: Any) -> bool:
    """`probe_pid` as a boolean: True for a live process (ours or not), False
    for a dead one or a value that is not a positive pid."""
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False
    if pid <= 0:
        return False
    try:
        probe_pid(pid)
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def make_readonly(path: str) -> None:
    """Mark a throwaway copy read-only (0444) so an editor refuses to "save"
    to it. POSIX only: Windows cannot remove or replace a read-only file, and
    whoever wrote the copy must stay able to swap it out or clean it up."""
    if not IS_WINDOWS:
        os.chmod(path, 0o444)


def euid() -> int:
    """The effective uid, or 0 where the platform has none (Windows): callers
    use it to give each user a private directory name under the shared temp
    dir, and Windows' temp dir is already per-user."""
    return os.geteuid() if hasattr(os, "geteuid") else 0


def venv_python(venv_dir: str) -> str:
    """Where a venv keeps its own interpreter: `Scripts\\python.exe` on Windows,
    `bin/python` elsewhere."""
    if IS_WINDOWS:
        return os.path.join(venv_dir, "Scripts", "python.exe")
    return os.path.join(venv_dir, "bin", "python")


def _is_fs_root(root: str) -> bool:
    """`/`, a drive root (`C:\\`) or a UNC share root (`\\\\srv\\share\\`)."""
    return os.path.splitdrive(root)[1].strip(os.sep + "/") == ""


def is_within(path: str, root: str, *, strict: bool = False,
              fs_root_ok: bool = True) -> bool:
    """Whether *path* is *root* or lies beneath it, compared as `normcase` forms
    (case-insensitive and slash-agnostic on Windows, byte-exact on POSIX).

    Tolerates a *root* that already ends in a separator (a drive root `C:\\`
    or POSIX `/`), which `startswith(root + os.sep)` gets wrong. Segment-aware:
    `/a/bc` is not within `/a/b`; a trailing separator on *path* counts as
    beneath, as `startswith(root + os.sep)` did. `strict=True` excludes *root*
    itself. An empty *path* or *root* is never within anything.

    Trust boundaries (LAN allow-list, zip-slip, container checks) pass
    `fs_root_ok=False`: a *root* that is a whole filesystem or drive then
    contains nothing, so a mis-registered `D:\\` or `/` fails closed instead of
    exposing the volume. Pure string work: callers that need symlinks resolved
    pass realpath'd inputs."""
    if not path or not root:
        return False
    if not fs_root_ok and _is_fs_root(root):
        return False
    p = os.path.normcase(path)
    r = os.path.normcase(root)
    base = r.rstrip(os.sep)
    if p == r or p == base:
        return not strict
    return p.startswith(base + os.sep)


def relpath_within(path: str, start: str) -> str:
    """`os.path.relpath(path, start)`, except that a *path* with no relative
    spelling from *start* (a different drive on Windows, where relpath raises)
    comes back as ``..`` followed by the absolute path, so the usual "starts
    with `..`" outside-the-root test covers it."""
    try:
        return os.path.relpath(path, start)
    except ValueError:
        return os.pardir + os.sep + os.path.abspath(path)


# ===========================================================================
# CLI harness spawn on Windows: shim resolution, child env, registry PATH,
# spawn flags, per-shell command lines, Claude Code hook entries.
#
# Everything below takes its OS as an argument (`platform=`, `isfile=`,
# `which=`, `winreg=`), so the Windows half is unit-tested on Linux.
# ===========================================================================

import ntpath as _ntpath
import re as _re
import shlex as _shlex
import shutil as _shutil

CREATE_NO_WINDOW = 0x08000000
CREATE_NEW_PROCESS_GROUP = 0x00000200


def _is_win(platform: str | None) -> bool:
    return IS_WINDOWS if platform is None else platform == "win32"


class ShimError(OSError):
    """A Windows launcher script (`.cmd`/`.bat`/`.ps1`) whose real target
    could not be worked out, and whose arguments cmd.exe would mangle."""


_SHIM_EXTS = (".cmd", ".bat", ".ps1")
_NODE_SCRIPT_EXTS = (".js", ".mjs", ".cjs")
#: What cmd.exe hands a batch file untouched, bare or inside the quotes
#: `list2cmdline` adds. Anything else (`< > & | ^ % ! "`, newlines) is re-read
#: by cmd.exe as syntax (D1615, the BatBadBut class).
#: `\Z`, not `$`: a trailing newline must not pass (cmd.exe drops everything
#: after the first line, silently and with exit code 0; measured).
_CMD_SAFE_ARG = _re.compile(r"\A[A-Za-z0-9_\-./\\:=@+,~ ]*\Z")
#: cmd.exe refuses a line near 8,191 characters (9,000 measured failing). The
#: fallback through it stays far below, leaving room for `cmd.exe /c "…"`.
_CMD_LINE_MAX = 2000
#: `CreateProcess` takes at most 32,767 characters of command line; past it
#: Python raises `WinError 206 The filename or extension is too long`.
WIN_COMMAND_LINE_MAX = 32767


class CommandLineTooLong(OSError):
    """An argv Windows cannot start: its command line exceeds
    `WIN_COMMAND_LINE_MAX`. Raised before the spawn, with the size in the
    message, instead of the unrelated-looking WinError 206."""


def check_command_line(argv: list, *, platform: str | None = None) -> None:
    """Raise `CommandLineTooLong` when `argv` cannot be started on Windows.
    A no-op elsewhere."""
    if not _is_win(platform):
        return
    size = len(subprocess.list2cmdline([str(a) for a in argv]))
    if size >= WIN_COMMAND_LINE_MAX:
        raise CommandLineTooLong(
            "cannot start %s: its command line is %d characters and Windows "
            "allows %d. The largest argument is %d characters; it has to "
            "travel in a file or on stdin instead." % (
                argv[0], size, WIN_COMMAND_LINE_MAX,
                max(len(str(a)) for a in argv)))
_CURSOR_VERSION_DIR = _re.compile(
    r"^(\d{4})\.(\d{1,2})\.(\d{1,2})(-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$")
_SET_PROG = _re.compile(r'(?im)^\s*@?\s*SET\s+"?_prog=([^"\r\n]*?)"?\s*$')
_PS1_CALL = _re.compile(r'(?m)^\s*(?:\$input\s*\|\s*)?&\s+(.*?)\s*\$args\s*$')


def _read_text(path: str) -> str:
    with open(path, encoding="utf-8", errors="replace") as fh:
        return fh.read()


def _split_quoted(line: str) -> list[str]:
    """Split on blanks, honouring double quotes (which are dropped)."""
    out: list[str] = []
    cur: list[str] = []
    quoted = started = False
    for ch in line:
        if ch == '"':
            quoted = not quoted
            started = True
        elif ch in " \t" and not quoted:
            if started:
                out.append("".join(cur))
            cur, started = [], False
        else:
            cur.append(ch)
            started = True
    if started:
        out.append("".join(cur))
    return out


def _last_command(line: str) -> str:
    """The text after the last unquoted `&` / `|` (npm's shim chains
    `endLocal & goto … || title … & "%_prog%" "…" %*` on one line)."""
    quoted, cut = False, 0
    for i, ch in enumerate(line):
        if ch == '"':
            quoted = not quoted
        elif ch in "&|" and not quoted:
            cut = i + 1
    return line[cut:]


def _cmd_shim_candidates(text: str, here: str) -> list[list[str]]:
    """Every `<prog> <args…> %*` line of a batch shim, `%~dp0` expanded."""
    progs = _SET_PROG.findall(text)
    root = here.rstrip("\\/") + "\\"

    def expand(token: str) -> str:
        for var in ("%~dp0", "%dp0%"):
            token = token.replace(var + "\\", root).replace(var, root)
        return token

    found: list[list[str]] = []
    for raw in text.splitlines():
        line = _last_command(raw.strip().lstrip("@").strip())
        tokens = _split_quoted(line)
        if len(tokens) < 2 or tokens[-1] != "%*":
            continue
        tokens = tokens[:-1]
        heads = progs if tokens[0].lower() == "%_prog%" else [tokens[0]]
        for head in heads:
            argv = [expand(t) for t in [head, *tokens[1:]]]
            if not any("%" in t for t in argv):
                found.append(argv)
    return found


def _ps1_shim_candidates(text: str, here: str) -> list[list[str]]:
    """Every `& "<prog>" "<script>" $args` line of an npm `.ps1` shim."""
    root = here.rstrip("\\/")
    found = []
    for body in _PS1_CALL.findall(text):
        argv = [t.replace("$basedir", root).replace("$exe", ".exe").replace("/", "\\")
                for t in _split_quoted(body)]
        if argv and not any("$" in t for t in argv):
            found.append(argv)
    return found


def _cursor_launcher(here: str, isfile: Any, listdir: Any) -> list[str] | None:
    """Cursor's own launcher (`cursor-agent.cmd` -> powershell ->
    `cursor-agent.ps1`): node.exe + index.js beside it, else in the newest
    `versions\\<YYYY.MM.DD-…>` directory. The same choice the .ps1 makes."""
    def pair(folder: str) -> list[str] | None:
        node, index = _ntpath.join(folder, "node.exe"), _ntpath.join(folder, "index.js")
        return [node, index] if isfile(node) and isfile(index) else None

    direct = pair(here)
    if direct:
        return direct
    versions = _ntpath.join(here, "versions")
    try:
        names = listdir(versions)
    except OSError:
        return None
    dated = []
    for name in names:
        m = _CURSOR_VERSION_DIR.match(name)
        if m:
            dated.append((int(m.group(1)), int(m.group(2)), int(m.group(3)), name))
    for *_date, name in sorted(dated, reverse=True):
        got = pair(_ntpath.join(versions, name))
        if got:
            return got
    return None


def _is_cursor_launcher(path: str, text: str) -> bool:
    name = _ntpath.basename(path).lower()
    return ("cursor-agent.ps1" in text or "cursor-agent-promote-staged" in text
            or (name.startswith(("cursor-agent.", "agent.")) and "index.js" in text))


def resolve_cli_shim(path: str, *, isfile: Any = None, read_text: Any = None,
                     which: Any = None, listdir: Any = None,
                     _depth: int = 0) -> list[str] | None:
    """The argv prefix that runs what a Windows launcher script runs, with a
    real executable first; None when `path` is not a launcher script (an
    `.exe`) or is one this cannot read.

    Understands npm / pnpm / yarn `cmd-shim` output (`.cmd` and `.ps1`, the
    old and the new layout, a node entry point or a native `.exe` target) and
    Cursor's installer launcher. Windows paths throughout (`ntpath`), whatever
    the host OS, so it is testable anywhere."""
    isfile = isfile or os.path.isfile
    read_text = read_text or _read_text
    which = which or _shutil.which
    listdir = listdir or os.listdir
    again = dict(isfile=isfile, read_text=read_text, which=which, listdir=listdir)
    ext = _ntpath.splitext(path)[1].lower()
    if not ext:
        # `…\npm\codex` is the sh shim; its `.cmd` twin is the Windows one.
        if isfile(path + ".exe"):
            return [path + ".exe"]
        if isfile(path + ".cmd"):
            return resolve_cli_shim(path + ".cmd", _depth=_depth, **again)
        return None
    if ext not in _SHIM_EXTS or _depth > 3:
        return None
    here = _ntpath.dirname(path)
    try:
        text = read_text(path)
    except OSError:
        return None
    if _is_cursor_launcher(path, text):
        got = _cursor_launcher(here, isfile, listdir)
        if got:
            return got
    candidates = (_ps1_shim_candidates(text, here) if ext == ".ps1"
                  else _cmd_shim_candidates(text, here))
    bare = None
    for argv in candidates:
        head = argv[0]
        if len(argv) == 1:
            # A direct target: a native binary, another shim, or a script.
            target_ext = _ntpath.splitext(head)[1].lower()
            if not isfile(head):
                continue
            if target_ext in _SHIM_EXTS:
                inner = resolve_cli_shim(head, _depth=_depth + 1, **again)
                if inner:
                    return inner
                continue
            if target_ext in _NODE_SCRIPT_EXTS:
                node = which("node")
                if node:
                    return [node, head]
                continue
            return [head]
        if "\\" in head or "/" in head:
            if isfile(head):
                return argv
            continue
        if bare is None:
            bare = argv
    if bare is not None:
        found = which(bare[0])
        if found and _ntpath.splitext(found)[1].lower() not in _SHIM_EXTS:
            return [found, *bare[1:]]
    return None


def cli_argv(argv: list, *, platform: str | None = None, path: str | None = None,
             **inject: Any) -> list:
    """`argv` ready for `Popen` with NO shell in between: on Windows a
    launcher script in `argv[0]` is replaced by the real executable it runs
    (`node.exe` + entry point, or the native binary). Unchanged elsewhere.

    `CreateProcess` cannot run a `.cmd`; Python silently goes through
    `cmd.exe /c`, which re-reads `< > & | ^ %` inside the arguments and caps
    the line at 8191 characters (D1615). A launcher that cannot be resolved
    still runs through cmd.exe when every argument is inert there; otherwise
    this raises `ShimError` instead of letting cmd.exe rewrite the arguments.
    `path` is the PATH `node` is looked up on (default: this process's)."""
    argv = list(argv)
    if not argv or not _is_win(platform):
        return argv
    head = str(argv[0])
    ext = _ntpath.splitext(head)[1].lower()
    if ext and ext not in _SHIM_EXTS:
        check_command_line(argv, platform="win32")
        return argv
    if path is not None and "which" not in inject:
        inject["which"] = lambda name: _shutil.which(name, path=path)
    prefix = resolve_cli_shim(head, **inject)
    if prefix:
        argv = [*prefix, *argv[1:]]
        check_command_line(argv, platform="win32")
        return argv
    if not ext:
        check_command_line(argv, platform="win32")
        return argv
    rest = [str(a) for a in argv[1:]]
    inert = all(_CMD_SAFE_ARG.match(a) for a in rest)
    if ext != ".ps1" and inert and len(subprocess.list2cmdline(argv)) < _CMD_LINE_MAX:
        return argv
    raise ShimError(
        "cannot start %s without cmd.exe rewriting its arguments: it is a "
        "launcher script whose target could not be read. Point the CLI's "
        "FUSED_RENDER_*_BIN override at the real executable." % head)


# ------------------------------------------------------------------ child env

def merge_env(*envs: Any, platform: str | None = None) -> dict:
    """One environment from several, later ones winning. On Windows names are
    case-insensitive, so `Path` and `PATH` would otherwise both reach the child
    (which one wins is then up to the CRT): names are upper-cased there, as
    `os.environ` itself does. A None value removes the name."""
    win = _is_win(platform)
    out: dict = {}
    for env in envs:
        for key, value in (env or {}).items():
            key = key.upper() if win else key
            if value is None:
                out.pop(key, None)
            else:
                out[key] = value
    return out


def powershell_env(env: Any = None, *, platform: str | None = None) -> dict:
    """The environment for a `powershell.exe` (Windows PowerShell 5.1) child:
    `env` (default `os.environ`) without `PSModulePath`.

    A server started from PowerShell 7 inherits pwsh's `PSModulePath`; handed
    on to Windows PowerShell 5.1 it makes that shell load pwsh's incompatible
    core modules and lose its own (`Get-FileHash is not recognized`, which is
    how Claude's `install.ps1` failed on a real runner). Without the variable
    each PowerShell computes its own default. A plain copy off Windows."""
    out = dict(os.environ if env is None else env)
    if _is_win(platform):
        for key in [k for k in out if k.upper() == "PSMODULEPATH"]:
            del out[key]
    return out


_REGISTRY_ENV_KEYS = (
    ("HKEY_CURRENT_USER", "Environment"),
    ("HKEY_LOCAL_MACHINE",
     r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"),
)


def registry_path(winreg: Any = None, *, platform: str | None = None,
                  expandvars: Any = None, sep: str = ";") -> list[str]:
    """The user then machine `Path` directories as the registry holds them NOW
    (what a newly opened terminal would get). An installer that ran after this
    process started changed only that, never our own environment. Empty off
    Windows, and for anything unreadable."""
    if winreg is None:
        if not _is_win(platform):
            return []
        # The same opt-out as the POSIX login-shell PATH probe (login_path.py),
        # which the test suite sets: a test that narrows PATH to its own fake
        # CLI must not have this machine's real PATH handed back to it. Without
        # this a Windows test of the installer found the runner's real npm and
        # ran `npm install -g` for real.
        if os.environ.get("FUSED_RENDER_NO_LOGIN_PATH"):
            return []
        try:
            import winreg  # type: ignore[no-redef]
        except ImportError:
            return []
    expandvars = expandvars or os.path.expandvars
    out: list[str] = []
    for root_name, sub in _REGISTRY_ENV_KEYS:
        try:
            with winreg.OpenKey(getattr(winreg, root_name), sub) as key:
                value, _kind = winreg.QueryValueEx(key, "Path")
        except OSError:
            continue
        for part in expandvars(str(value)).split(sep):
            part = part.strip().strip('"')
            if part:
                out.append(part)
    return out


def path_with(current: str, extra: list, *, platform: str | None = None,
              front: bool = False) -> str:
    """`current` PATH plus the `extra` directories it lacks (compared
    case-insensitively on Windows), order kept."""
    win = _is_win(platform)
    sep = ";" if win else os.pathsep

    def key(part: str) -> str:
        return part.rstrip("\\/").lower() if win else part

    parts = [p for p in (current or "").split(sep) if p]
    seen = {key(p) for p in parts}
    added = []
    for part in extra:
        if part and key(part) not in seen:
            seen.add(key(part))
            added.append(part)
    return sep.join(added + parts if front else parts + added)


def refresh_path_from_registry(env: Any = None, winreg: Any = None, *,
                               platform: str | None = None) -> list[str]:
    """Append to `env`'s PATH (default `os.environ`) the registry directories
    it lacks; returns what was added. The Windows stand-in for asking the
    user's login shell for its PATH. A no-op elsewhere."""
    if winreg is None and not _is_win(platform):
        return []
    env = os.environ if env is None else env
    current = env.get("PATH", "") or ""
    have = [p for p in current.split(";") if p]
    merged = path_with(current, registry_path(winreg, platform="win32"),
                       platform="win32")
    added = merged.split(";")[len(have):] if merged else []
    if added:
        env["PATH"] = merged
    return added


# ---------------------------------------------------------------- spawn flags

def no_window_kwargs(*, platform: str | None = None, detach: bool = False) -> dict:
    """`Popen` kwargs for a console program started by a server that may have
    no console of its own: without `CREATE_NO_WINDOW` Windows opens (and
    flashes) a console window per child. `detach=True` also puts the child in
    its own process group / session, as `detach_kwargs()` does. Empty off
    Windows unless detaching."""
    if not _is_win(platform):
        return {"start_new_session": True} if detach else {}
    flags = CREATE_NO_WINDOW
    if detach:
        flags |= CREATE_NEW_PROCESS_GROUP
        if platform is None:
            flags |= detach_kwargs().get("creationflags", 0)
    return {"creationflags": flags}


# ------------------------------------------------- command lines for a shell

SHELL_KINDS = ("posix", "pwsh", "powershell", "cmd")
_PS_BARE = _re.compile(r"^[A-Za-z0-9_./\\:=+][A-Za-z0-9_./\\:=+-]*$")
_PS_FLAG = _re.compile(r"^--?[A-Za-z][A-Za-z0-9-]*(=[A-Za-z0-9_./\\:+-]*)?$")
_CMD_BARE = _re.compile(r"^[A-Za-z0-9_./\\:=+@-]+$")


def shell_kind(shell: str | None, *, platform: str | None = None) -> str:
    """Which command language a shell executable speaks: `pwsh` (PowerShell
    7+), `powershell` (Windows PowerShell 5.1), `cmd`, or `posix` (bash, zsh,
    sh, Git Bash). Empty: the platform's default (`powershell` on Windows,
    `posix` elsewhere)."""
    name = (shell or "").replace("\\", "/").rsplit("/", 1)[-1].lower()
    if name.endswith(".exe"):
        name = name[:-4]
    if name in ("pwsh", "powershell", "cmd"):
        return name
    if name:
        return "posix"
    return "powershell" if _is_win(platform) else "posix"


def default_shell_kind(*, platform: str | None = None, which: Any = None,
                       env: Any = None) -> str:
    """The kind of the shell the app's own terminal opens: on Windows the
    `FUSED_RENDER_TERMINAL_SHELL` override, else pwsh, else Windows
    PowerShell, else cmd (terminal_profiles' order). `posix` elsewhere."""
    if not _is_win(platform):
        return "posix"
    which = which or _shutil.which
    env = os.environ if env is None else env
    override = env.get("FUSED_RENDER_TERMINAL_SHELL")
    if override:
        return shell_kind(override, platform="win32")
    if which("pwsh"):
        return "pwsh"
    if which("powershell"):
        return "powershell"
    return "cmd"


def shell_quote(arg: str, kind: str = "posix") -> str:
    """One argument, quoted for `kind`."""
    arg = str(arg)
    if kind == "posix":
        return _shlex.quote(arg)
    if kind in ("pwsh", "powershell"):
        if _PS_BARE.match(arg) or _PS_FLAG.match(arg):
            return arg
        return "'" + arg.replace("'", "''") + "'"
    if kind == "cmd":
        if _CMD_BARE.match(arg):
            return arg
        return '"' + arg.replace('"', '""') + '"'
    raise ValueError("unknown shell kind: %r" % (kind,))


def shell_join(argv: list, kind: str = "posix") -> str:
    """A command line that runs `argv` when typed at a `kind` prompt."""
    argv = [str(a) for a in argv]
    if kind == "posix":
        return _shlex.join(argv)
    words = [shell_quote(a, kind) for a in argv]
    if kind in ("pwsh", "powershell") and words and words[0].startswith("'"):
        # A quoted first word is a string expression in PowerShell, not a
        # command: the call operator runs it.
        words[0] = "& " + words[0]
    return " ".join(words)


_DRIVE_PATH = _re.compile(r"^([A-Za-z]):[\\/]")


def _msys_path(path: str) -> str:
    """A Windows drive path as Git Bash spells it inside `$PATH`
    (`C:\\a b` -> `/c/a b`): there `:` separates entries, so `C:\\…` would
    split in two. Any other path (every POSIX one) is returned untouched."""
    m = _DRIVE_PATH.match(path)
    if not m:
        return path
    return "/" + m.group(1).lower() + "/" + path[3:].replace("\\", "/")


def shell_command_line(argv: list | None = None, *, kind: str = "posix",
                       cwd: str | None = None, path_prepend: str | None = None,
                       command: str | None = None) -> str:
    """The line to type into a `kind` shell to run `argv` (or the already
    spelled `command`) in `cwd`, with `path_prepend` first on PATH.

    posix: `cd <cwd> && PATH=<dir>:$PATH <cmd>` (the PATH is for that one
    command). Windows PowerShell 5.1 has no `&&`, so both PowerShells get
    `Set-Location …; if ($?) { … }`; cmd gets `cd /d … && set "PATH=…" && …`.
    In PowerShell and cmd the PATH change lasts for the terminal session:
    neither has a one-command environment prefix."""
    run = command if command is not None else (shell_join(argv, kind) if argv else "")
    if kind == "posix":
        if path_prepend and run:
            run = "PATH={}:$PATH {}".format(
                _shlex.quote(_msys_path(path_prepend)), run)
        if cwd:
            go = "cd {}".format(_shlex.quote(cwd))
            return "{} && {}".format(go, run) if run else go
        return run
    if kind in ("pwsh", "powershell"):
        if path_prepend and run:
            run = "$env:PATH = '{};' + $env:PATH; {}".format(
                path_prepend.replace("'", "''"), run)
        if cwd:
            go = "Set-Location -LiteralPath '{}'".format(cwd.replace("'", "''"))
            return "{}; if ($?) {{ {} }}".format(go, run) if run else go
        return run
    if kind == "cmd":
        if path_prepend and run:
            run = 'set "PATH={};%PATH%" && {}'.format(path_prepend, run)
        if cwd:
            go = 'cd /d "{}"'.format(cwd)
            return "{} && {}".format(go, run) if run else go
        return run
    raise ValueError("unknown shell kind: %r" % (kind,))


# ----------------------------------------------------- Claude Code hook entry

def hook_entry(argv: list, *, posix_command: str | None = None,
               timeout: int | None = None, fail_closed: bool = False,
               platform: str | None = None) -> dict:
    """One `{"type": "command", …}` hook for Claude Code's settings.

    POSIX keeps the shell form (`posix_command`, default `shlex.join(argv)`).
    On Windows Claude Code runs a shell-form hook in Git Bash when that is
    installed and in PowerShell when it is not, and no quoting of a path with
    spaces is valid in both (a leading quoted path is a string expression in
    PowerShell; Windows PowerShell 5.1 has no `||`). So Windows uses the EXEC
    form: `command` is the executable, `args` its argument vector, no shell.
    `fail_closed` asks the CLI to block the tool call when the hook cannot
    start, fails or times out (`onFailure: block`, Claude Code 2.1.295+),
    which is what the POSIX wrapper's `|| exit 2` is for."""
    argv = [str(a) for a in argv]
    if _is_win(platform):
        entry: dict = {"type": "command", "command": argv[0], "args": argv[1:]}
        if fail_closed:
            entry["onFailure"] = "block"
    else:
        entry = {"type": "command",
                 "command": posix_command if posix_command is not None
                 else _shlex.join(argv)}
    if timeout is not None:
        entry["timeout"] = timeout
    return entry
