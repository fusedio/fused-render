"""Per-OS backend seam for the desktop supervisor.

`core.py` and `__main__.py` reach the genuinely platform-specific pieces —
single-instance election + IPC, the supervised process tree (tree-kill on
exit), the autostart toggle, and the native UI/shell helpers — only through
this module. Exactly one backend is ever live per process, so this is a
*module namespace*, not an ABC: dispatch on `sys.platform`, import the matching
backend package, and re-export its names. A platform with no backend raises at
import with a clear message.

Adding an OS is a new `supervisor/<os>/` package plus one more branch here —
no changes to `core.py`.

Re-exported surface (each backend must provide all of it):
  Job            — supervised process tree; `.spawn(...)`, `.close()` (tree-kill)
  instance       — single-instance election + IPC: InstanceNames, acquire(),
                   PrimaryInstance/SecondaryInstance, Request, CommandRejected
  startup        — autostart toggle: enabled(), set_enabled(bool)
  ui             — native dialogs/shell: alert, confirm_exit,
                   confirm_uninstall, report_open_rejected, pick_file,
                   open_path, open_uri, open_url
  SPAWN_ERRORS   — extra exception types `Job.spawn` may raise, beyond the
                   stdlib OSError/RuntimeError/TimeoutError the run loop handles

Optional hooks (a backend may omit them; core probes with getattr):
  integrate      — best-effort user-level desktop self-integration at startup
                   (Linux only: .desktop / MIME / icon + deep-link handler;
                   Windows registers through its installer)
  deintegrate    — reverse of integrate(): remove that desktop integration
                   (Linux only, driven by the tray "Uninstall" item;
                   integration-only, never app data or the binary)
  windows        — native app windows: a window host process
                   (`WindowHost.start()/open(url)/stop()`), WebKitGTK on
                   Linux (_linux/windows.py) and WebView2 on Windows
                   (_win32/windows.py); every failure degrades to the browser.
  update         — updater run by the supervisor: start_auto_checks(paths,
                   notify), check(paths). Windows only, and only when
                   `_win32/update.py` exists.
  PYTHON_FLAGS   — extra interpreter flags for the supervised server, placed
                   after `-I` (Windows: `-X utf8`, since `-I` ignores
                   PYTHONUTF8)
  READY_TIMEOUT_S
                 — how long the server may take to answer its readiness probe
                   before it is killed, shared by the start attempts (Windows:
                   90 s for a cold start; default 20 s per attempt, see core)

Hooks on the backend's own modules, probed the same way:
  startup.appimage_path / startup.respawn
                 — what a `fused-render://relaunch` restarts (Linux: the
                   AppImage; Windows: the launcher, outside the Job Object)
  instance.reap_payload_processes
                 — Windows: clear the install directory of running processes
                   before the installer replaces it
  ui.open_default_apps, ui.set_app_identity
                 — Windows: the Default apps settings page; the taskbar identity
"""
from __future__ import annotations

import sys

from fused_render import _platform

if sys.platform.startswith("linux"):
    from fused_render.supervisor._linux import instance, startup, ui, windows
    from fused_render.supervisor._linux.integration import deintegrate, integrate
    from fused_render.supervisor._linux.tree import Job

    # The Linux keeper spawns via stdlib primitives (subprocess / os), which
    # raise only OSError/RuntimeError/TimeoutError — all already handled by the
    # run loop — so there are no extra spawn exception types to declare here.
    SPAWN_ERRORS: tuple[type[BaseException], ...] = ()
elif _platform.IS_WINDOWS:
    from fused_render.supervisor._win32 import instance, startup, ui, windows
    from fused_render.supervisor._win32.job import Job

    # Every Win32 failure is raised as an OSError (see _win32/_api.py), which
    # the run loop already handles.
    SPAWN_ERRORS = ()
    PYTHON_FLAGS = ("-X", "utf8")
    # A cold start (first after an install or reboot, Defender scanning every
    # .pyc) was seen to need more than 20 s before the server's first log line
    # (#3034). Same cause and ceiling as the window host's START_TIMEOUT_S.
    READY_TIMEOUT_S = 90.0

    try:
        # OPTIONAL HOOK. Present only once `_win32/update.py` exists; core
        # finds it with getattr(_backend, "update", None).
        from fused_render.supervisor._win32 import update
    except ImportError:
        pass
else:
    raise RuntimeError(
        f"no desktop supervisor backend for {sys.platform!r} "
        "(supported: linux, win32)"
    )

__all__ = ["Job", "SPAWN_ERRORS", "instance", "startup", "ui"]
