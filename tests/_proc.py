"""Process helpers for tests that work on every OS.

A test that spawns a real host or daemon has to stop it afterwards and often
asks whether a pid is still alive. The POSIX spellings (`os.killpg`,
`signal.SIGKILL`, `os.kill(pid, 0)`) do not exist on Windows, or worse:
`os.kill(pid, 0)` there sends Ctrl-C. Use these instead.
"""
from __future__ import annotations

import os
import signal

from fused_render import _platform


def kill_hard(pid: int) -> None:
    """Kill `pid` and, where it leads one, its process group. Never raises."""
    if _platform.IS_WINDOWS:
        _platform.kill_tree(pid)
        return
    for fn in (os.killpg, os.kill):
        try:
            fn(pid, signal.SIGKILL)
        except OSError:
            pass


def alive(pid: int) -> bool:
    """Is `pid` a live process? Signal 0 on POSIX; a process handle on Windows."""
    return _platform.pid_alive(pid)
