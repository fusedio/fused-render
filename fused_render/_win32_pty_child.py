"""A `Popen`-shaped handle on a program running inside a Windows pseudo-console.

`pty.openpty` does not exist on Windows; ConPTY (through pywinpty) is what
gives a child a real terminal there. An interactive CLI step that refuses to
run on pipes (`opencode auth login`'s provider picker) is started through
this, and its caller keeps reading output and waiting for the exit the way it
does for a POSIX pty child.

pywinpty is imported lazily and only by `spawn`; tests pass their own
`spawner`, so the class itself is exercised on every OS.
"""
from __future__ import annotations

import subprocess
import time
from typing import Any, Callable, Optional

_POLL_S = 0.05
#: pywinpty's reader thread sends this in place of an empty read.
_IDLE_MARK = "0011Ignore"
#: How long one read waits for output before checking the child is alive.
READ_POLL_S = 0.2
#: Empty reads tolerated after the child exited: its last output may still
#: be in flight between pywinpty's reader thread and us.
_DRAIN_READS = 3


def read_console(pty: Any, size: int = 2048, poll_s: Optional[float] = None,
                 idle_s: float = 0.01) -> Optional[str]:
    """The next piece of a pywinpty `PtyProcess`'s output, or None once the
    program has exited and nothing is left.

    Written against what pywinpty 3.1.2 was measured doing on windows-latest:
    the native `PTY.read()` returns `''` at once when idle (a naive loop
    spins, 1.6M calls a second) and `read(blocking=True)` never returns on an
    idle console, exit or not. `PtyProcess.read` hides both behind a socket
    fed by a reader thread, so that socket gets a timeout here: a read then
    ends after `poll_s` with nothing, the child's liveness is checked, and a
    console whose program is gone is reported as finished instead of being
    waited on for ever. The reader thread's idle marker is dropped, alone or
    glued to real output."""
    poll_s = READ_POLL_S if poll_s is None else poll_s
    sock = getattr(pty, "fileobj", None)
    if sock is not None:
        try:
            sock.settimeout(poll_s)
        except (OSError, AttributeError):
            sock = None
    dead_reads = 0
    while True:
        timed_out = False
        try:
            text = pty.read(size)
        except TimeoutError:  # socket.timeout
            text, timed_out = "", True
        except Exception:  # EOFError, OSError, winpty.WinptyError
            return None
        text = (text or "").replace(_IDLE_MARK, "")
        if text:
            return text
        try:
            alive = bool(pty.isalive())
        except Exception:
            alive = False
        if not alive:
            dead_reads += 1
            if dead_reads >= _DRAIN_READS:
                return None
        if not timed_out:
            time.sleep(idle_s)   # an idle tick that came back at once


class PtyChild:
    """`pid`, `poll`, `wait(timeout)`, `terminate`, `kill`, plus `read` (bytes,
    b"" at end of output) and `write`. `stdin` / `stdout` are None: the
    console is the only channel."""

    stdin = None
    stdout = None

    def __init__(self, pty: Any) -> None:
        self._pty = pty
        self.pid = getattr(pty, "pid", None)
        self.returncode: Optional[int] = None

    def read(self, size: int = 2048) -> bytes:
        """The next chunk of console output, blocking; b"" once the program
        has exited and its output is drained."""
        text = read_console(self._pty, size)
        return b"" if text is None else text.encode("utf-8")

    def write(self, data: str) -> None:
        try:
            self._pty.write(data)
        except Exception:  # the console is gone
            pass

    def _alive(self) -> bool:
        try:
            return bool(self._pty.isalive())
        except Exception:
            return False

    def poll(self) -> Optional[int]:
        if self.returncode is None and not self._alive():
            code = getattr(self._pty, "exitstatus", None)
            self.returncode = code if isinstance(code, int) else -1
        return self.returncode

    def wait(self, timeout: Optional[float] = None) -> int:
        deadline = None if timeout is None else time.monotonic() + timeout
        while self.poll() is None:
            if deadline is not None and time.monotonic() >= deadline:
                raise subprocess.TimeoutExpired("pty child", timeout)
            time.sleep(_POLL_S)
        return self.returncode  # type: ignore[return-value]

    def terminate(self) -> None:
        self._end(force=False)

    def kill(self) -> None:
        self._end(force=True)

    def _end(self, force: bool) -> None:
        try:
            self._pty.terminate(force=force)
        except Exception:  # already gone
            pass

    def close(self) -> None:
        try:
            self._pty.close(force=True)
        except Exception:
            pass


def available() -> bool:
    """Whether pywinpty can be imported here."""
    try:
        import winpty  # noqa: F401
    except ImportError:
        return False
    return True


def spawn(argv: list, env: dict, cwd: Optional[str] = None,
          size: tuple = (30, 120),
          spawner: Optional[Callable[..., Any]] = None) -> PtyChild:
    """Start `argv` in a new pseudo-console. `argv[0]` must be a real
    executable (resolve launcher scripts with `_platform.cli_argv` first).
    Raises OSError when it cannot start."""
    if spawner is None:
        import winpty  # pywinpty; Windows only

        spawner = winpty.PtyProcess.spawn
    try:
        pty = spawner(list(argv), cwd=cwd, env=dict(env), dimensions=size)
    except OSError:
        raise
    except Exception as exc:  # winpty.WinptyError, FileNotFoundError subclasses
        raise OSError(str(exc)) from exc
    return PtyChild(pty)
