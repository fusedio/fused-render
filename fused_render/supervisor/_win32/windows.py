"""Supervisor-side owner of the Windows native-window host (`window_host.py`).

The Windows twin of `supervisor/_linux/windows.py`, and mostly that module:
the same `WindowHost` (start, open, give up after repeated failures, stop),
pointed at the WebView2 host and its own "could a host run here" check. Every
failure still collapses into "use a browser tab", so the app always has a way
to show its UI.

`launchable()` answers without starting .NET: pythonnet is installed, the
WebView2 SDK assemblies the installer build puts beside this file are there
(`webview2/`), and the WebView2 Runtime is registered for this machine or this
user. Windows 11 ships the runtime; Windows 10 gets it through Windows Update;
Windows Server and some managed machines may not have it.
"""
from __future__ import annotations

import importlib.util
import os
from pathlib import Path

from fused_render import window_host_ipc as ipc
from fused_render.supervisor._linux import windows as _shared
from fused_render.supervisor._win32.job import Job
from fused_render.supervisor.paths import DesktopPaths

_HOST_MODULE = "fused_render.supervisor._win32.window_host"

#: How long a starting host has to answer its pipe. Linux gives 10 s; here the
#: first start after an install loads .NET Framework and the WebView2 SDK with
#: Defender scanning every freshly written DLL and .pyc, which was seen to
#: take longer than that on a cold Windows Server VM. A later start is warm.
START_TIMEOUT_S = 90.0

#: How long an open that arrives while the host is still starting (the launch
#: window) waits for it before going to a browser tab instead (core.py;
#: Linux waits 3 s). The host keeps starting either way, so later opens get
#: native windows.
open_wait_s = 20.0

#: Where the installer build drops the WebView2 SDK's assemblies
#: (scripts/build_windows_installer.ps1, pinned by `webview2.json`).
WEBVIEW2_DIR = Path(__file__).resolve().parent / "webview2"
WEBVIEW2_FILES = ("Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll",
                  "WebView2Loader.dll")

#: The WebView2 Runtime's EdgeUpdate client id (Microsoft's documented way to
#: tell whether the Evergreen runtime is installed).
_RUNTIME_CLIENT = r"Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

preference_enabled = _shared.preference_enabled


def wanted() -> bool:
    """Whether a host could make sense in this process's environment at all:
    the supervisor tests' "never show anything" switch and the opt-out
    variable, as on Linux. Windows always has a desktop."""
    if "FUSED_RENDER_SUPERVISOR_NO_BROWSER" in os.environ:
        return False
    return not os.environ.get("FUSED_RENDER_NO_NATIVE_WINDOWS")


def runtime_version() -> str | None:
    """The installed WebView2 Runtime's version, or None. Machine-wide
    installs register under the 32-bit view of HKLM, per-user ones under
    HKCU; "0.0.0.0" is what an uninstalled runtime leaves behind."""
    import winreg  # noqa: PLC0415 - Windows only

    for root, key in ((winreg.HKEY_LOCAL_MACHINE, "SOFTWARE\\WOW6432Node\\" + _RUNTIME_CLIENT),
                      (winreg.HKEY_LOCAL_MACHINE, "SOFTWARE\\" + _RUNTIME_CLIENT),
                      (winreg.HKEY_CURRENT_USER, "Software\\" + _RUNTIME_CLIENT)):
        try:
            with winreg.OpenKey(root, key) as handle:
                value, _kind = winreg.QueryValueEx(handle, "pv")
        except OSError:
            continue
        if isinstance(value, str) and value and value != "0.0.0.0":
            return value
    return None


def unavailable_reason() -> str | None:
    """Why no host can run here, in words for the supervisor log; None when
    one can."""
    if not wanted():
        return "turned off for this process"
    if importlib.util.find_spec("pythonnet") is None:
        return "pythonnet is not installed"
    missing = [name for name in WEBVIEW2_FILES if not (WEBVIEW2_DIR / name).is_file()]
    if missing:
        return f"the WebView2 SDK files are missing ({', '.join(missing)})"
    try:
        version = runtime_version()
    except OSError as error:
        return f"could not read the registry for the WebView2 Runtime: {error}"
    if version is None:
        return ("the Microsoft Edge WebView2 Runtime is not installed "
                "(https://developer.microsoft.com/microsoft-edge/webview2/)")
    return None


def launchable() -> bool:
    return unavailable_reason() is None


def server_environment(paths: DesktopPaths) -> dict[str, str]:
    """Env for the SERVER process, as on Linux: where to reach the host, and
    whether one could run here. Logs once, at launch, why there will be no
    windows when there will not."""
    if not wanted():
        return {}
    env = {ipc.ENV_SOCKET: str(ipc.socket_path(paths.runtime))}
    reason = unavailable_reason()
    if reason is None:
        env[ipc.ENV_LAUNCHABLE] = "1"
    else:
        paths.log(f"native windows unavailable, using browser tabs: {reason}")
    return env


class WindowHost(_shared.WindowHost):
    host_module = _HOST_MODULE
    wanted = staticmethod(wanted)
    python_flags = ("-X", "utf8")

    def __init__(self, paths: DesktopPaths, port: int, *, job_factory=Job,
                 start_timeout: float = START_TIMEOUT_S) -> None:
        super().__init__(paths, port, job_factory=job_factory, start_timeout=start_timeout)
