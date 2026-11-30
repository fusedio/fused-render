"""Console-window policy for the packaged Windows app.

The desktop supervisor starts the server with no console (CREATE_NO_WINDOW).
When a process without a console starts a console program (git, uv, node, a
project's python.exe), Windows gives that child a console of its own: a black
window that flashes up for every spawn. The fix is one creation flag on every
child, and the one place every child goes through is `subprocess.Popen`
(`asyncio`'s subprocess transport subclasses it), so the flag is added there.

Applied only inside a supervised desktop server. A server started from a
terminal (`fused-render serve`) has a console its children share, and there the
flag would hide a child's output from that terminal.
"""
from __future__ import annotations

import os
import subprocess

_DESKTOP_ENV = "FUSED_RENDER_DESKTOP_INSTANCE_ID"
# Flags that already decide the child's console: adding CREATE_NO_WINDOW to
# them is either ignored or (CREATE_NEW_CONSOLE) contradicts the caller.
_DETACHED_PROCESS = 0x0000_0008
_CREATE_NEW_CONSOLE = 0x0000_0010


def install_no_window_policy(environ=None, no_window=None, popen=None) -> bool:
    """Make every `subprocess.Popen` in this process create its child without
    a console window. Returns whether the policy is (now) installed.

    A no-op unless this is a supervised desktop server on Windows. "On
    Windows" is read off `subprocess.CREATE_NO_WINDOW`, which exists nowhere
    else. `environ`, `no_window` and `popen` (the class to patch) are
    injectable for tests. Idempotent."""
    if popen is None:
        popen = subprocess.Popen
    if environ is None:
        environ = os.environ
    if no_window is None:
        no_window = getattr(subprocess, "CREATE_NO_WINDOW", None)
    if no_window is None or _DESKTOP_ENV not in environ:
        return False
    original = popen.__init__
    if getattr(original, "_fused_render_no_window", False):
        return True

    def init(self, *args, **kwargs):
        flags = kwargs.get("creationflags", 0) or 0
        if not flags & (_DETACHED_PROCESS | _CREATE_NEW_CONSOLE):
            kwargs["creationflags"] = flags | no_window
        original(self, *args, **kwargs)

    init._fused_render_no_window = True  # type: ignore[attr-defined]
    popen.__init__ = init
    return True
