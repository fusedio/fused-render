"""Supervisor-side owner of the Linux native-window host (`window_host.py`).

`core.py` asks this for a window and gets True (shown) or False (use the
browser): the host being absent, declining, crashed or never startable all
collapse into False, so the app always has a way to show its UI. The reason is
logged once per session, never per click.

Stdlib only; GTK itself is never loaded here — the host is a separate
process. `launchable()` probes for the GTK/WebKit2 typelibs through `gi`
(PyGObject's loader), which is enough to answer "could a host run here" from
a typelib lookup alone, without opening a display connection or touching
`gi.repository`.
"""
from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

from fused_render import window_host_ipc as ipc
from fused_render.supervisor._linux.tree import Job
from fused_render.supervisor.paths import DesktopPaths

_START_TIMEOUT_S = 10.0
_OPEN_TIMEOUT_S = ipc.CALLER_TIMEOUT_S
_HOST_MODULE = "fused_render.supervisor._linux.window_host"

#: A timed-out (or main-loop-stalled) `open` is not by itself proof the host
#: is dead — only this many IN A ROW, with the process still alive and the socket still
#: connecting, means something.
_MAX_CONSECUTIVE_TIMEOUTS = 3

#: After `quit`'s reply, how long to let the host exit on its own (it saves
#: window frames on the way out) before `stop()` falls back to `_close_job`'s
#: SIGTERM/SIGKILL, which would otherwise race that save.
_QUIT_EXIT_WAIT_S = 2.0


def preference_enabled(state_dir: Path) -> bool:
    """`native_windows_enabled` from prefs.json (default ON, opt-out), read
    without importing the server's prefs module (it pulls in fastapi). Also
    the host's own read of its startup `enabled` state (`window_host.py`'s
    `on_listening`), once its socket is listening."""
    try:
        data = json.loads((Path(state_dir) / "prefs.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return True
    return not (isinstance(data, dict) and data.get("native_windows_enabled") is False)


def wanted() -> bool:
    """Whether a host could even make sense in this process's environment —
    module-level so a caller (core.py's server-environment hook) can ask
    without building a `WindowHost` just to reach this check."""
    # NO_BROWSER is the supervisor tests' (and headless installs') "never
    # show anything" switch; a session without a display cannot host GTK.
    if "FUSED_RENDER_SUPERVISOR_NO_BROWSER" in os.environ:
        return False
    if os.environ.get("FUSED_RENDER_NO_NATIVE_WINDOWS"):
        return False
    return bool(os.environ.get("WAYLAND_DISPLAY") or os.environ.get("DISPLAY"))


def _toolkit_present() -> bool:
    """Whether GTK 3 / WebKit2 4.1 are importable — the same dependency
    `window_host.py`'s `load_toolkit` needs, checked by typelib lookup alone
    (`gi.require_version`, no `gi.repository` import) so it stays cheap
    enough to call from this long-running process instead of the host's
    own, which also opens a display connection."""
    try:
        import gi
    except ImportError:
        return False
    try:
        gi.require_version("Gtk", "3.0")
        gi.require_version("Gdk", "3.0")
        gi.require_version("WebKit2", "4.1")
    except ValueError:
        return False
    return True


def launchable() -> bool:
    """Whether a host could run here at all — `wanted()`'s environment check
    plus the toolkit dependency — independent of whether one is running right
    now. The server reports this (`server_environment`, below) so its
    Preferences section can stay up, and the switch stay flippable, across a
    restart with the preference off and no host to ping."""
    return wanted() and _toolkit_present()


def server_environment(paths: DesktopPaths) -> dict[str, str]:
    """Env for the SERVER process: where to reach the host, and whether one
    could run here at all. Empty when no host will run, so the server
    installs no hooks and behaves as before."""
    if not wanted():
        return {}
    env = {ipc.ENV_SOCKET: str(ipc.socket_path(paths.runtime))}
    if _toolkit_present():
        env[ipc.ENV_LAUNCHABLE] = "1"
    return env


class WindowHost:
    #: The host module this supervisor runs, and the check that says whether
    #: one makes sense here at all: the Windows backend
    #: (`supervisor/_win32/windows.py`) subclasses this with its own two.
    host_module = _HOST_MODULE
    wanted = staticmethod(wanted)
    #: Interpreter flags after `-I` (Windows: `-X utf8`, which `-I` would
    #: otherwise drop with PYTHONUTF8).
    python_flags: tuple[str, ...] = ()

    def __init__(self, paths: DesktopPaths, port: int, *, job_factory=Job,
                 start_timeout: float = _START_TIMEOUT_S) -> None:
        self._paths = paths
        self._port = port
        self._job_factory = job_factory
        self._timeout = start_timeout
        self._job = None
        self._process = None
        self._logged = False
        self._consecutive_timeouts = 0
        self.available = False
        self.log = paths.log
        self.socket = ipc.socket_path(paths.runtime)

    def _log_once(self, message: str) -> None:
        if not self._logged:
            self._logged = True
            self.log(f"native windows unavailable, using browser tabs: {message}")

    def start(self) -> bool:
        if not self.wanted():
            return False
        output = self._paths.logs / "window-host.log"
        try:
            output.unlink()  # so a startup failure reads only its own reason
        except OSError:
            pass
        arguments = ["-I", *self.python_flags, "-m", self.host_module,
                     "--port", str(self._port),
                     "--socket", str(self.socket),
                     "--state", str(self._paths.state)]
        job = self._job_factory()
        self._job = job
        try:
            process = job.spawn(Path(sys.executable), arguments, output=output)
        except Exception as error:  # noqa: BLE001 - any spawn failure means "no host"
            self._give_up(f"could not start the window host: {error}")
            return False
        self._process = process
        deadline = time.monotonic() + self._timeout
        while time.monotonic() < deadline:
            if ipc.ping(self.socket):
                self.available = True
                self._consecutive_timeouts = 0
                return True
            if process.wait(0):
                self._give_up(_last_line(output) or "the window host exited at startup")
                return False
            time.sleep(0.1)
        self._give_up("the window host did not become ready in time")
        return False

    def _give_up(self, reason: str) -> None:
        self.available = False
        self._log_once(reason)
        self._close_job()

    def _close_job(self) -> None:
        job, self._job = self._job, None
        self._process = None
        if job is not None:
            try:
                job.close()
            except Exception:  # noqa: BLE001 - teardown is best effort
                pass

    def open(self, url: str, activation_token: str | None = None) -> bool:
        """True if the host accepted ``url`` (it shows it on its GTK thread);
        False means "open it in a browser".
        ``activation_token`` (an `XDG_ACTIVATION_TOKEN`/`DESKTOP_STARTUP_ID`
        from the launch that triggered this open, when there was one) rides
        along so the host can hand focus-stealing prevention over to the
        compositor instead of just popping up unfocused; omitted when there
        is none, so the IPC payload is unchanged for every other open."""
        if not self.available:
            return False
        payload = {"cmd": "open", "url": url}
        if activation_token:
            payload["activation_token"] = activation_token
        try:
            reply = ipc.request(self.socket, payload, _OPEN_TIMEOUT_S)
        except ipc.HostUnavailable as error:
            self._open_failed(error)
            return False
        if reply.get("reason") == ipc.MAIN_LOOP_STALLED:
            self._count_failure("the window host's main loop is not responding")
            return False
        self._consecutive_timeouts = 0
        return bool(reply.get("ok"))

    def _open_failed(self, error: "ipc.HostUnavailable") -> None:
        """One `open` could not be answered. Only give up the whole host when
        there is real evidence it is gone: the process exited, or the socket
        itself refused the connection (ECONNREFUSED/ENOENT — `request`'s
        `from error` keeps that original OSError as `__cause__`). A bare
        timeout with the process still running just falls back to a browser tab
        for this one open — unless it keeps happening."""
        if self._process is not None and self._process.wait(0):
            self._give_up(f"the window host process exited: {error}")
            return
        if isinstance(error.__cause__, (ConnectionRefusedError, FileNotFoundError)):
            self._give_up(f"the window host socket is gone: {error}")
            return
        self._count_failure(f"timed out answering open ({error})")

    def _count_failure(self, what: str) -> None:
        """One more `open` in a row the host could not take (a timeout, or a
        refusal for a hung main loop); at `_MAX_CONSECUTIVE_TIMEOUTS` the host
        is given up on, otherwise this one open falls back to a browser tab."""
        self._consecutive_timeouts += 1
        if self._consecutive_timeouts >= _MAX_CONSECUTIVE_TIMEOUTS:
            self._give_up(
                f"the window host failed {self._consecutive_timeouts} opens in a row "
                f"({what})"
            )
            return
        self._log_once(f"the window host: {what}; opening a browser tab for this one")

    def stop(self) -> None:
        if self._job is None:
            self.available = False
            return
        if self.available:
            try:
                ipc.request(self.socket, {"cmd": "quit"}, 1.0)
            except ipc.HostUnavailable:
                pass
            else:
                # Give the host a bounded window to exit on its own — it
                # saves window frames on the way out — before falling through
                # to _close_job's SIGTERM/SIGKILL, which would otherwise race
                # that save.
                if self._process is not None:
                    self._process.wait(int(_QUIT_EXIT_WAIT_S * 1000))
        self.available = False
        self._close_job()


def _last_line(path: Path) -> str:
    try:
        lines = [ln.strip() for ln in path.read_text(encoding="utf-8", errors="replace").splitlines()]
    except OSError:
        return ""
    lines = [ln for ln in lines if ln]
    return lines[-1] if lines else ""
