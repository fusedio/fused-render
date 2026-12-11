"""Start at sign-in (the HKCU Run key), and what "start the app" means here.

Installed layout this module relies on (scripts/windows/installer.iss):

    payload\\<launcher>.exe      the one native stub; Start Menu and Run-key target
    payload\\payload.complete    written last by the installer
    payload\\python\\pythonw.exe  sys.executable of this process

The Run key must name the launcher, not pythonw.exe: the uninstaller removes
the entry by matching the launcher's quoted path.

Every function takes its inputs (`executable`, the registry module, the value
name) as arguments with real defaults, so the decisions are tested on Linux
and the registry round trip on Windows uses a value name of its own.
"""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

_RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
_VALUE_NAME = "FusedRenderDesktop"
_SUPERVISOR_MODULE = "fused_render.supervisor"


def _winreg():
    import winreg  # Windows-only stdlib module: imported at call time

    return winreg


def launcher_exe(executable: str | None = None) -> Path | None:
    """The installed launcher stub, or None when this is not an installed app
    (a pip install, a dev checkout).

    Its name varies per product build, so it is discovered: the one `*.exe`
    beside the `payload.complete` marker. The marker is what makes the parent
    of the interpreter's directory a payload at all; without that check a
    system Python at `C:\\Python312\\python.exe` would have us look for a
    launcher in `C:\\`.

    Raises FileNotFoundError when the payload holds no launcher or more than
    one: a guess would write a Run key that starts the wrong program."""
    payload_dir = Path(executable or sys.executable).resolve().parent.parent
    if not (payload_dir / "payload.complete").is_file():
        return None
    candidates = sorted(payload_dir.glob("*.exe"))
    if len(candidates) != 1:
        raise FileNotFoundError(
            f"could not identify the launcher exe in {payload_dir} "
            f"(found {[c.name for c in candidates]})"
        )
    return candidates[0]


def launch_command(executable: str | None = None) -> list[str]:
    """argv that starts the supervisor the way this one was started: the
    launcher when installed, otherwise this interpreter's windowless twin
    running the module."""
    launcher = launcher_exe(executable)
    if launcher is not None:
        return [str(launcher)]
    python = Path(executable or sys.executable)
    windowless = python.with_name("pythonw.exe")
    return [str(windowless if windowless.is_file() else python), "-m", _SUPERVISOR_MODULE]


def run_value(executable: str | None = None) -> str:
    """The Run-key command line: `"<program>" [args] --startup`. The program
    is ALWAYS quoted, spaces or not: the uninstaller finds the entry by that
    quoted prefix."""
    program, *arguments = launch_command(executable)
    return " ".join([f'"{program}"', subprocess.list2cmdline([*arguments, "--startup"])])


def enabled(*, value_name: str = _VALUE_NAME, reg=None) -> bool:
    reg = reg or _winreg()
    try:
        with reg.OpenKey(reg.HKEY_CURRENT_USER, _RUN_KEY) as key:
            reg.QueryValueEx(key, value_name)
        return True
    except FileNotFoundError:
        return False


def set_enabled(
    value: bool, *, value_name: str = _VALUE_NAME, command: str | None = None, reg=None
) -> None:
    """Write or remove the Run value. Raises OSError on a registry failure:
    the tray logs it and leaves its checkbox on the real state."""
    reg = reg or _winreg()
    if not value:
        try:
            with reg.OpenKey(reg.HKEY_CURRENT_USER, _RUN_KEY, 0, reg.KEY_SET_VALUE) as key:
                reg.DeleteValue(key, value_name)
        except FileNotFoundError:
            pass
        return
    if command is None:
        command = run_value()
    with reg.CreateKeyEx(reg.HKEY_CURRENT_USER, _RUN_KEY, 0, reg.KEY_SET_VALUE) as key:
        reg.SetValueEx(key, value_name, 0, reg.REG_SZ, command)


def respawn(executable: str | None = None, spawn=None) -> None:
    """Start a successor supervisor that outlives this one (the
    `fused-render://relaunch` path; core calls it after teardown, with the
    election already released). Raises OSError if it cannot be started."""
    if spawn is None:
        from fused_render.supervisor._win32.job import spawn_breakaway as spawn
    spawn(launch_command(executable))
