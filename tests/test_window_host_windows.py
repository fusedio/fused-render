"""The Windows native-window host (supervisor/_win32/window_host.py, WebView2)
and what reaches it: the named-pipe transport in window_host_ipc, the
supervisor side (supervisor/_win32/windows.py) and the server hooks.

The WebView2 backend's event handlers are plain Python over a few .NET
objects, so they run here against fakes on every OS. The pipe round trip only
runs on Windows; the real window is opened by the installer smoke test
(scripts/windows/smoke_window_host.py).
"""
from __future__ import annotations

import sys
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

from fused_render import linux_windows, window_host_ipc as ipc, window_policy
from fused_render.supervisor._win32 import window_host, windows
from fused_render.supervisor.paths import DesktopPaths

PORT = 1777
ORIGIN = f"http://127.0.0.1:{PORT}"
windows_only = pytest.mark.skipif(sys.platform != "win32", reason="named pipes are Windows-only")


@pytest.fixture(autouse=True)
def _clean_hooks():
    window_policy.native_hooks.clear()
    yield
    window_policy.native_hooks.clear()


# ---- transport ---------------------------------------------------------------

def test_one_pipe_name_per_socket_path(tmp_path):
    a, b = tmp_path / "a" / "window-host.sock", tmp_path / "b" / "window-host.sock"
    assert ipc.pipe_name(a) == ipc.pipe_name(str(a))
    assert ipc.pipe_name(a) != ipc.pipe_name(b)
    assert ipc.pipe_name(a).startswith("\\\\.\\pipe\\FusedRender.WindowHost.")


@windows_only
def test_a_request_round_trips_over_the_named_pipe(tmp_path):
    sock = tmp_path / "window-host.sock"
    stop, seen = threading.Event(), []
    listening = threading.Event()

    def handler(command):
        seen.append(command)
        if command.get("cmd") == "boom":
            raise RuntimeError("no")
        return {"ok": True, "echo": command.get("url")}

    ipc.serve(sock, handler, stop, on_listening=listening.set)
    try:
        assert listening.is_set()
        assert ipc.ping(sock, timeout=2.0)
        assert ipc.request(sock, {"cmd": "open", "url": ORIGIN + "/é"}, 5.0) == {"ok": True, "echo": ORIGIN + "/é"}
        assert ipc.request(sock, {"cmd": "boom"}, 5.0)["ok"] is False
    finally:
        stop.set()
    assert [c["cmd"] for c in seen] == ["ping", "open", "boom"]


@windows_only
def test_a_missing_pipe_reads_as_a_gone_host(tmp_path):
    with pytest.raises(ipc.HostUnavailable) as caught:
        ipc.request(tmp_path / "nobody.sock", {"cmd": "ping"}, 1.0)
    assert isinstance(caught.value.__cause__, FileNotFoundError)
    assert ipc.ping(tmp_path / "nobody.sock") is False


class _FakePipeApi:
    """`_winapi` as `_pipe_connect` uses it, over a fake clock: the pipe is
    busy for the first ``busy`` waits (each spends the time it was given and
    times out), or missing altogether."""
    GENERIC_READ, GENERIC_WRITE, NULL, OPEN_EXISTING = 1, 2, 0, 3
    FILE_FLAG_OVERLAPPED, PIPE_READMODE_MESSAGE = 4, 5

    def __init__(self, busy=0, missing=False):
        self.now, self.busy, self.missing = 0.0, busy, missing
        self.waits, self.modes, self.closed = [], [], []

    def clock(self):
        return self.now

    def _busy(self, code):
        error = OSError(f"winerror {code}")
        error.winerror = code
        return error

    def WaitNamedPipe(self, name, ms):
        self.waits.append(ms)
        if self.missing:
            raise FileNotFoundError(2, "The system cannot find the file specified")
        if self.busy:
            self.busy -= 1
            self.now += ms / 1000
            raise self._busy(ipc._ERROR_SEM_TIMEOUT)

    def CreateFile(self, name, access, share, security, disposition, flags, template):
        return "handle"

    def SetNamedPipeHandleState(self, handle, mode, max_count, timeout):
        self.modes.append((handle, mode))

    def CloseHandle(self, handle):
        self.closed.append(handle)


def test_a_busy_pipe_gives_up_at_the_callers_deadline_not_twenty_seconds():
    # multiprocessing's PipeClient retries a busy pipe for 20 s whatever the
    # caller's timeout; a 0.3 s ping then held a prefs read that long (#3033).
    api = _FakePipeApi(busy=10_000)
    with pytest.raises(ipc.HostUnavailable) as caught:
        ipc._pipe_connect(r"\\.\pipe\x", 0.3, api=api, clock=api.clock)
    assert api.now == pytest.approx(0.3, abs=0.002)
    assert all(1 <= ms <= 300 for ms in api.waits)
    # A busy pipe is not a gone host: `WindowHost` must not give up on it.
    assert not isinstance(caught.value.__cause__, FileNotFoundError)


def test_a_pipe_that_frees_up_in_time_is_opened_in_message_mode():
    api = _FakePipeApi(busy=2)
    assert ipc._pipe_connect(r"\\.\pipe\x", 5.0, api=api, clock=api.clock) == "handle"
    assert api.modes == [("handle", api.PIPE_READMODE_MESSAGE)]


def test_a_missing_pipe_raises_file_not_found_at_once():
    api = _FakePipeApi(missing=True)
    with pytest.raises(FileNotFoundError):
        ipc._pipe_connect(r"\\.\pipe\x", 5.0, api=api, clock=api.clock)
    assert len(api.waits) == 1 and api.now == 0.0


@windows_only
def test_a_ping_to_a_pipe_whose_only_instance_is_taken_fails_fast(tmp_path):
    import _winapi
    import time

    name = ipc.pipe_name(tmp_path / "busy.sock")
    server = _winapi.CreateNamedPipe(
        name, _winapi.PIPE_ACCESS_DUPLEX,
        _winapi.PIPE_TYPE_MESSAGE | _winapi.PIPE_READMODE_MESSAGE | _winapi.PIPE_WAIT,
        1, 4096, 4096, _winapi.NMPWAIT_WAIT_FOREVER, _winapi.NULL)
    holder = _winapi.CreateFile(name, _winapi.GENERIC_READ | _winapi.GENERIC_WRITE, 0, _winapi.NULL,
                                _winapi.OPEN_EXISTING, 0, _winapi.NULL)
    try:
        start = time.monotonic()
        assert ipc.ping(tmp_path / "busy.sock", timeout=0.3) is False
        # A liveness bound for the failing case: the old client waited 20 s.
        assert time.monotonic() - start < 10
    finally:
        _winapi.CloseHandle(holder)
        _winapi.CloseHandle(server)


# ---- supervisor side -----------------------------------------------------------

def test_wanted_honours_the_opt_outs(monkeypatch):
    monkeypatch.delenv("FUSED_RENDER_SUPERVISOR_NO_BROWSER", raising=False)
    monkeypatch.delenv("FUSED_RENDER_NO_NATIVE_WINDOWS", raising=False)
    assert windows.wanted() is True
    monkeypatch.setenv("FUSED_RENDER_NO_NATIVE_WINDOWS", "1")
    assert windows.wanted() is False
    monkeypatch.delenv("FUSED_RENDER_NO_NATIVE_WINDOWS")
    monkeypatch.setenv("FUSED_RENDER_SUPERVISOR_NO_BROWSER", "1")
    assert windows.wanted() is False


@pytest.fixture
def launchable_machine(monkeypatch, tmp_path):
    """Everything a host needs, faked: pythonnet found, the SDK files present,
    a registered runtime."""
    monkeypatch.delenv("FUSED_RENDER_SUPERVISOR_NO_BROWSER", raising=False)
    monkeypatch.delenv("FUSED_RENDER_NO_NATIVE_WINDOWS", raising=False)
    sdk = tmp_path / "webview2"
    sdk.mkdir()
    for name in windows.WEBVIEW2_FILES:
        (sdk / name).write_bytes(b"")
    monkeypatch.setattr(windows, "WEBVIEW2_DIR", sdk)
    monkeypatch.setattr(windows.importlib.util, "find_spec",
                        lambda name: object() if name == "pythonnet" else None)
    monkeypatch.setattr(windows, "runtime_version", lambda: "131.0.2903.70")
    return sdk


def test_launchable_needs_pythonnet_the_sdk_and_the_runtime(launchable_machine, monkeypatch):
    assert windows.unavailable_reason() is None and windows.launchable() is True
    monkeypatch.setattr(windows, "runtime_version", lambda: None)
    assert "WebView2 Runtime is not installed" in windows.unavailable_reason()
    monkeypatch.setattr(windows, "runtime_version", lambda: "131.0")
    (launchable_machine / "WebView2Loader.dll").unlink()
    assert "WebView2Loader.dll" in windows.unavailable_reason()
    monkeypatch.setattr(windows.importlib.util, "find_spec", lambda name: None)
    assert windows.unavailable_reason() == "pythonnet is not installed"


def test_server_environment_says_why_there_are_no_windows(launchable_machine, monkeypatch, tmp_path):
    paths = DesktopPaths.under(tmp_path / "root")
    paths.create()
    env = windows.server_environment(paths)
    assert env == {ipc.ENV_SOCKET: str(ipc.socket_path(paths.runtime)), ipc.ENV_LAUNCHABLE: "1"}
    monkeypatch.setattr(windows, "runtime_version", lambda: None)
    env = windows.server_environment(paths)
    assert ipc.ENV_LAUNCHABLE not in env
    log = (paths.logs / "supervisor.log").read_text(encoding="utf-8")
    assert "native windows unavailable, using browser tabs" in log and "WebView2 Runtime" in log


def test_the_window_host_runs_the_webview2_module_with_utf8(launchable_machine, tmp_path):
    spawned = []

    class FakeProcess:
        def wait(self, _ms):
            return True  # exits at once: start() gives up, which is all this checks

    class FakeJob:
        def spawn(self, application, arguments, output=None):
            spawned.append(arguments)
            return FakeProcess()

        def close(self):
            pass

    paths = DesktopPaths.under(tmp_path / "root")
    paths.create()
    host = windows.WindowHost(paths, PORT, job_factory=FakeJob, start_timeout=1.0)
    assert host.start() is False
    assert spawned[0][:5] == ["-I", "-X", "utf8", "-m", "fused_render.supervisor._win32.window_host"]


def test_the_server_takes_the_hooks_on_windows():
    assert linux_windows.install(PORT, environ={ipc.ENV_SOCKET: "C:/x/h.sock",
                                                ipc.ENV_LAUNCHABLE: "1"}, platform="win32") is True
    assert set(window_policy.native_hooks) >= {"apply", "usable"}
    assert window_policy.native_hooks["usable"]() is True


# ---- the WebView2 backend's handlers, against fakes ------------------------------

class _Enum(SimpleNamespace):
    pass


def _backend(tmp_path, popups):
    host = SimpleNamespace(port=PORT, popup=lambda url, kind: popups.append((url, kind)))
    tk = SimpleNamespace(Core=SimpleNamespace(
        CoreWebView2PermissionState=_Enum(Allow="allow", Deny="deny"),
        CoreWebView2DownloadState=_Enum(InProgress="in_progress", Completed="completed")))
    return window_host.WebView2Backend(tk, lambda: host, Path(tmp_path), lambda m: None)


def test_main_frame_navigation_follows_the_window_policy(tmp_path):
    popups = []
    backend = _backend(tmp_path, popups)
    own = SimpleNamespace(Uri=ORIGIN + "/explorer", Cancel=False)
    backend._on_navigation(own)
    assert own.Cancel is False and popups == []
    away = SimpleNamespace(Uri="https://example.com/docs", Cancel=False)
    backend._on_navigation(away)
    assert away.Cancel is True and popups == [("https://example.com/docs", "open_external")]
    # The renderer-crash page (NavigateToString) must load, not be cancelled.
    for uri in ("about:blank", "data:text/html;charset=utf-8;base64,PGI+"):
        crash_page = SimpleNamespace(Uri=uri, Cancel=False)
        backend._on_navigation(crash_page)
        assert crash_page.Cancel is False


def test_popups_never_get_a_webview2_window_of_their_own(tmp_path):
    popups = []
    backend = _backend(tmp_path, popups)
    for uri in (ORIGIN + "/tasks", "https://example.com", "about:blank"):
        event = SimpleNamespace(Uri=uri, Handled=False)
        backend._on_new_window(event)
        assert event.Handled is True
    assert popups == [(ORIGIN + "/tasks", "new_window"), ("https://example.com", "open_external")]


def test_permissions_are_for_the_apps_own_pages_only(tmp_path):
    backend = _backend(tmp_path, [])
    own = SimpleNamespace(Uri=ORIGIN + "/capture", State=None)
    backend._on_permission(own)
    assert own.State == "allow"
    foreign = SimpleNamespace(Uri="https://example.com/embed", State=None)
    backend._on_permission(foreign)
    assert foreign.State == "deny"


def test_a_download_gets_a_free_name_and_gives_it_back(tmp_path):
    backend = _backend(tmp_path, [])
    (tmp_path / "data.csv").write_text("taken", encoding="utf-8")
    handlers = []

    class Operation:
        State = "in_progress"

        class StateChanged:  # noqa: N801 - mimics a .NET event's +=
            pass

    operation = Operation()
    operation.StateChanged = SimpleNamespace(__iadd__=None)

    class Event:
        ResultFilePath = str(tmp_path / "data.csv")
        DownloadOperation = operation

    class Hookable:
        def __iadd__(self, handler):
            handlers.append(handler)
            return self

    operation.StateChanged = Hookable()
    event = Event()
    backend._on_download(event)
    assert event.ResultFilePath == str(tmp_path / "data (1).csv")
    assert window_policy._reservation_key(event.ResultFilePath) in window_policy._reserved_destinations
    operation.State = "completed"
    handlers[0](operation, None)
    assert window_policy._reservation_key(event.ResultFilePath) not in window_policy._reserved_destinations


def test_the_windows_command_is_answered_beside_the_host(tmp_path):
    calls = []
    backend = SimpleNamespace(run_on_main=lambda fn: fn(), describe=lambda: [{"url": ORIGIN + "/"}])
    host = SimpleNamespace(dispatch=lambda c: calls.append(c) or {"ok": True})
    assert window_host._dispatch(host, backend, {"cmd": "windows"}) == {"ok": True, "windows": [{"url": ORIGIN + "/"}]}
    assert window_host._dispatch(host, backend, {"cmd": "ping"}) == {"ok": True}
    assert calls == [{"cmd": "ping"}]


def test_the_host_exits_unavailable_without_its_toolkit(monkeypatch, tmp_path):
    def missing():
        raise window_host.ToolkitUnavailable("the WebView2 SDK files are missing (x)")

    monkeypatch.setattr(window_host, "load_toolkit", missing)
    code = window_host.main(["--port", str(PORT), "--socket", str(tmp_path / "s"),
                             "--state", str(tmp_path)])
    assert code == window_host.EXIT_UNAVAILABLE


# ---- startup budget ---------------------------------------------------------------

def test_a_cold_windows_host_gets_longer_than_linux(launchable_machine, tmp_path):
    """First start after an install loads .NET with Defender scanning every
    new file: 10 s was seen to run out on a cold Windows Server VM, and a host
    that misses its start is killed and never retried for the session."""
    from fused_render.supervisor._linux import windows as linux

    paths = DesktopPaths.under(tmp_path / "root")
    paths.create()
    host = windows.WindowHost(paths, PORT, job_factory=object)
    assert host._timeout == windows.START_TIMEOUT_S > linux._START_TIMEOUT_S


def test_the_launch_window_waits_for_a_slow_host(monkeypatch):
    """core.py waits the backend's `open_wait_s` for a host still starting."""
    try:
        from fused_render.supervisor import _backend, core
    except RuntimeError:  # no supervisor backend on this OS (macOS)
        pytest.skip("no supervisor backend on this OS")

    monkeypatch.setattr(_backend, "windows", windows, raising=False)
    waited = []
    monkeypatch.setattr(core._host_attempt_done, "wait", waited.append)
    monkeypatch.setattr(core, "_host_paths", object())
    monkeypatch.setattr(core, "_window_host", None)
    assert core._resolve_window_host() is None
    assert waited == [windows.open_wait_s] and windows.open_wait_s > core._HOST_WAIT_S
