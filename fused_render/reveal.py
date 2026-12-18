"""Show a path in the OS file manager: one place for what each platform runs.

macOS `open`, Windows Explorer, WSL's Windows-side Explorer, else `xdg-open`.

WSL is its own case. A distro has no Linux file manager, so `xdg-open <folder>` finds no handler and falls
back to `x-www-browser`: a Linux Chrome that was seen to start a runaway chain of processes (32k children
in a few hours) until the per-user process limit made every new thread fail. The folder lives on the
Windows desktop anyway, so Explorer is asked to show it, through `wslpath -w`.

`launch` also reaps what it starts. A bare `Popen` whose exit is never read leaves a zombie behind.

Stdlib only.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
import threading

from fused_render import _wsl
from fused_render._platform import IS_WINDOWS


def _windows_path(path: str):
    """`path` as Windows spells it (`C:\\x`, or `\\\\wsl.localhost\\Ubuntu\\x` inside the distro), or None."""
    wslpath = shutil.which("wslpath")
    if not wslpath:
        return None
    try:
        out = subprocess.run([wslpath, "-w", path], capture_output=True, text=True, encoding="utf-8",
                             errors="replace", timeout=5,
                             stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        return None
    win = out.stdout.strip()
    return win if out.returncode == 0 and win else None


def _wsl_argv(path: str, open_dir: bool):
    explorer = _wsl.windows_exe("explorer.exe")
    win = _windows_path(path) if explorer else None
    if not win:
        return None
    # Explorer exits 1 on success, so nobody reads its exit code.
    return [explorer, win] if open_dir else [explorer, f"/select,{win}"]


def argv(path: str, *, open_dir: bool):
    """The command that shows `path`. `open_dir`: a folder is opened; otherwise `path` is shown selected
    inside its folder. On Linux (plain `xdg-open`) the folder is all it can do, so `path` becomes its parent."""
    if IS_WINDOWS:
        return ["explorer", f"/select,{os.path.normpath(path)}"]
    if sys.platform == "darwin":
        return ["open", path] if open_dir else ["open", "-R", path]
    if _wsl.is_wsl():
        found = _wsl_argv(path, open_dir)
        if found:
            return found
        # No Explorer to hand it to (interop off): a Linux xdg-open would only reach a browser. Do nothing.
        return None
    # Trailing slash stripped first: dirname("/a/b/") is "/a/b" itself.
    return ["xdg-open", path if open_dir else os.path.dirname(os.path.normpath(path))]


def launch(cmd) -> None:
    """Start `cmd` detached from this server's stdio and wait for it on a thread, so it never turns zombie."""
    kw = {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
    if not IS_WINDOWS:
        kw["start_new_session"] = True
    # posix-spawn-exempt: `cmd` is the OS's file-manager launcher from `argv` above, never git.
    proc = subprocess.Popen(cmd, **kw)
    if proc is not None:
        threading.Thread(target=_wait, args=(proc,), name="fused-reveal-reaper", daemon=True).start()


def _wait(proc) -> None:
    try:
        proc.wait()
    except Exception:  # noqa: BLE001 — best effort; nothing to report to
        pass


def open_path(path: str, *, open_dir: bool = True) -> bool:
    """Show `path` in the file manager. False when this machine has nothing to show it with."""
    if IS_WINDOWS and open_dir:
        os.startfile(path)  # type: ignore[attr-defined]
        return True
    cmd = argv(path, open_dir=open_dir)
    if not cmd:
        return False
    launch(cmd)
    return True
