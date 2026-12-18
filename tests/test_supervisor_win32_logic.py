"""The Windows supervisor backend's decisions, on every OS.

`supervisor/_win32/` keeps its Win32 calls in `_api.py` and takes everything
else as an argument (the registry module, the process list, `Popen`, the
environment), so what it decides is tested here with no Windows involved. The
calls themselves are exercised for real in `test_supervisor_win32.py`, which
runs only on Windows.
"""
import ctypes
import os
import queue
import subprocess
import threading
import time

import pytest

from fused_render import windows_process
from fused_render.supervisor import protocol
from fused_render.supervisor._win32 import _api, instance, job, startup
from fused_render.supervisor.paths import DesktopPaths

SID = "S-1-5-21-1-2-3-1001"


# ---- _api: layout and naming ------------------------------------------------

@pytest.mark.skipif(ctypes.sizeof(ctypes.c_void_p) != 8, reason="Win64 layout")
def test_the_structures_have_their_win64_sizes():
    # SetInformationJobObject rejects a JOBOBJECT_EXTENDED_LIMIT_INFORMATION of
    # the wrong size, and x86-64 lays these out the same on every OS.
    assert ctypes.sizeof(_api.JOBOBJECT_BASIC_LIMIT_INFORMATION) == 64
    assert ctypes.sizeof(_api.IO_COUNTERS) == 48
    assert ctypes.sizeof(_api.JOBOBJECT_EXTENDED_LIMIT_INFORMATION) == 144
    assert ctypes.sizeof(_api.SECURITY_ATTRIBUTES) == 24


def test_the_dacl_admits_system_and_the_user_only():
    assert _api.sddl_for(SID) == f"D:P(A;;GA;;;SY)(A;;GA;;;{SID})"


def test_the_instance_names_are_the_upgrade_contract():
    # An installer's --shutdown-for-upgrade has to find a supervisor from an
    # older build: these two names must never change.
    names = instance.InstanceNames.with_suffix("v1", sid=SID)
    assert names.mutex == rf"Local\FusedRender.Supervisor.v1.{SID}"
    assert names.pipe == rf"\\.\pipe\FusedRender.Supervisor.v1.{SID}"
    assert names.sid == SID


# ---- instance: one frame in, one status out ---------------------------------

def _answering(requests, status):
    """Answer the next queued request with `status`, like the run loop does."""
    seen = []

    def worker():
        request = requests.get(timeout=10)
        seen.append(request.command)
        request.response.put(status)

    thread = threading.Thread(target=worker, daemon=True)
    thread.start()
    return seen, thread


def test_a_decoded_command_is_queued_and_its_status_returned():
    requests = queue.Queue()
    seen, thread = _answering(requests, 0)
    frame = protocol.encode(protocol.Open(r"C:\data\a b.csv"))
    assert instance._answer(frame, requests) == (0, False)
    thread.join(10)
    assert seen == [protocol.Open(r"C:\data\a b.csv")]


def test_a_rejected_command_reports_status_one():
    requests = queue.Queue()
    _seen, thread = _answering(requests, 1)
    assert instance._answer(protocol.encode(protocol.OpenHome()), requests) == (1, False)
    thread.join(10)


def test_shutdown_for_upgrade_stops_the_pipe_after_it_is_answered():
    requests = queue.Queue()
    _seen, thread = _answering(requests, 0)
    frame = protocol.encode(protocol.ShutdownForUpgrade())
    assert instance._answer(frame, requests) == (0, True)
    thread.join(10)


@pytest.mark.parametrize("frame", [b"", b"\x00", b"not a frame at all"])
def test_a_frame_that_does_not_decode_never_reaches_the_run_loop(frame):
    # b"\x00" is `stop_serving`'s own poke: it must stay distinguishable from
    # a real command.
    requests = queue.Queue()
    assert instance._answer(frame, requests) == (1, False)
    assert requests.empty()


def test_an_unanswered_command_is_rejected_at_the_deadline():
    requests = queue.Queue()
    frame = protocol.encode(protocol.OpenHome())
    assert instance._answer(frame, requests, answer_timeout=0.01) == (1, False)
    assert isinstance(requests.get_nowait().command, protocol.OpenHome)


# ---- instance: the payload sweep --------------------------------------------

def _payload(tmp_path, marker=True):
    payload = tmp_path / "payload"
    (payload / "python").mkdir(parents=True)
    if marker:
        (payload / "payload.complete").write_text("", encoding="utf-8")
    return str(payload)


class _Processes:
    """A process table whose entries disappear when terminated."""

    def __init__(self, table, immortal=()):
        self.table = dict(table)
        self.immortal = set(immortal)
        self.terminated = []

    def list(self):
        return list(self.table.items())

    def terminate(self, pid):
        self.terminated.append(pid)
        if pid not in self.immortal:
            self.table.pop(pid, None)


def test_the_sweep_does_nothing_outside_an_installed_payload(tmp_path):
    # A developer running --shutdown-for-upgrade from a venv must never have
    # that venv's processes killed: no payload.complete, no sweep.
    payload = _payload(tmp_path, marker=False)
    procs = _Processes({10: os.path.join(payload, "python", "python.exe")})
    instance._wait_payload_gone(
        time.monotonic() + 5, payload, processes=procs.list, terminate=procs.terminate, keep=set())
    assert procs.terminated == []


def test_the_sweep_kills_what_runs_from_the_payload_and_nothing_else(tmp_path):
    payload = _payload(tmp_path)
    procs = _Processes({
        10: os.path.join(payload, "python", "pythonw.exe"),     # the server
        11: os.path.join(payload, "PYTHON", "Python.EXE").upper(),  # case differs
        12: os.path.join(payload, "launcher.exe"),              # our parent: spared
        13: payload + "-other" + os.sep + "x.exe",              # a sibling directory
        14: os.path.join(str(tmp_path), "elsewhere", "git.exe"),
    })
    instance._wait_payload_gone(
        time.monotonic() + 5, payload, processes=procs.list, terminate=procs.terminate, keep={12})
    assert sorted(procs.terminated) == [10, 11]
    assert sorted(procs.table) == [12, 13, 14]


def test_the_sweep_times_out_when_a_process_survives(tmp_path):
    payload = _payload(tmp_path)
    procs = _Processes({10: os.path.join(payload, "python", "pythonw.exe")}, immortal={10})
    with pytest.raises(TimeoutError):
        instance._wait_payload_gone(
            time.monotonic(), payload, processes=procs.list, terminate=procs.terminate, keep=set())
    assert procs.terminated == [10]


# ---- job: environment and the breakaway spawn -------------------------------

def test_an_override_replaces_a_differently_cased_inherited_name():
    env = job.environment_block({"PATH": r"C:\tools"}, base={"Path": r"C:\Windows", "A": "1"})
    assert env == {"PATH": r"C:\tools", "A": "1"}


def test_the_parents_interpreter_identity_is_not_inherited():
    base = {"PYTHONHOME": "h", "PythonPath": "p", "PYTHONUTF8": "1", "KEEP": "k"}
    assert job.environment_block(None, base=base) == {"PYTHONUTF8": "1", "KEEP": "k"}


def test_an_explicit_override_may_set_a_stripped_name():
    assert job.environment_block({"PYTHONPATH": "x"}, base={"PYTHONPATH": "y"}) == {"PYTHONPATH": "x"}


def test_the_job_kills_on_close_and_allows_asked_for_breakaway():
    assert job.JOB_LIMIT_FLAGS == 0x2000 | 0x0800


class _Popen:
    def __init__(self, refuse_breakaway=False):
        self.calls = []
        self.refuse_breakaway = refuse_breakaway

    def __call__(self, argv, **kwargs):
        self.calls.append((argv, kwargs))
        if self.refuse_breakaway and kwargs["creationflags"] & job.CREATE_BREAKAWAY_FROM_JOB:
            raise PermissionError(13, "Access is denied")
        return "process"


def test_a_breakaway_child_leaves_the_job_with_no_console_and_no_handles():
    popen = _Popen()
    assert job.spawn_breakaway(("setup.exe", "/VERYSILENT"), cwd="C:\\", popen=popen) == "process"
    [(argv, kwargs)] = popen.calls
    assert argv == ["setup.exe", "/VERYSILENT"]
    flags = kwargs.pop("creationflags")
    assert flags & job.CREATE_BREAKAWAY_FROM_JOB
    assert flags & job.CREATE_NO_WINDOW
    assert flags & job.CREATE_NEW_PROCESS_GROUP
    assert kwargs == {
        "cwd": "C:\\", "env": None, "close_fds": True,
        "stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL,
    }


def test_a_job_that_forbids_breakaway_still_gets_its_child_started():
    # Someone else's job (a CI runner's) can refuse the flag. Starting the
    # child inside that job beats not starting it.
    popen = _Popen(refuse_breakaway=True)
    assert job.spawn_breakaway(["setup.exe"], popen=popen) == "process"
    first, second = (kwargs["creationflags"] for _argv, kwargs in popen.calls)
    assert first & job.CREATE_BREAKAWAY_FROM_JOB
    assert second == first & ~job.CREATE_BREAKAWAY_FROM_JOB


def test_any_other_spawn_failure_is_not_retried():
    def popen(argv, **kwargs):
        raise FileNotFoundError(2, "no such file")

    with pytest.raises(FileNotFoundError):
        job.spawn_breakaway(["missing.exe"], popen=popen)


# ---- startup: what the Run key starts ---------------------------------------

def _installed(tmp_path, launchers=("FusedRender.exe",), marker=True):
    payload = tmp_path / "payload"
    (payload / "python").mkdir(parents=True)
    python = payload / "python" / "pythonw.exe"
    python.write_text("", encoding="utf-8")
    for name in launchers:
        (payload / name).write_text("", encoding="utf-8")
    if marker:
        (payload / "payload.complete").write_text("", encoding="utf-8")
    return payload, str(python)


def test_the_launcher_is_the_one_exe_beside_the_payload_marker(tmp_path):
    payload, python = _installed(tmp_path)
    assert startup.launcher_exe(python) == (payload / "FusedRender.exe").resolve()
    assert startup.launch_command(python) == [str((payload / "FusedRender.exe").resolve())]


def test_without_the_marker_there_is_no_launcher_to_guess(tmp_path):
    # A system Python at C:\Python312\python.exe must not make us pick some
    # unrelated C:\*.exe as "the launcher".
    _payload_dir, python = _installed(tmp_path, marker=False)
    assert startup.launcher_exe(python) is None
    assert startup.launch_command(python) == [python, "-m", "fused_render.supervisor"]


def test_a_plain_install_starts_the_windowless_interpreter(tmp_path):
    scripts = tmp_path / "venv" / "Scripts"
    scripts.mkdir(parents=True)
    (scripts / "python.exe").write_text("", encoding="utf-8")
    (scripts / "pythonw.exe").write_text("", encoding="utf-8")
    assert startup.launch_command(str(scripts / "python.exe")) == [
        str(scripts / "pythonw.exe"), "-m", "fused_render.supervisor"]


@pytest.mark.parametrize("launchers", [(), ("A.exe", "B.exe")])
def test_an_ambiguous_payload_is_an_error_not_a_guess(tmp_path, launchers):
    _payload_dir, python = _installed(tmp_path, launchers=launchers)
    with pytest.raises(FileNotFoundError):
        startup.launcher_exe(python)


def test_the_run_value_always_quotes_the_program(tmp_path):
    # The uninstaller finds the entry by the quoted launcher path, so the
    # quotes are there whether or not the path has a space in it.
    payload, python = _installed(tmp_path)
    launcher = (payload / "FusedRender.exe").resolve()
    assert startup.run_value(python) == f'"{launcher}" --startup'


class _Registry:
    """The slice of `winreg` the Run-key toggle uses, over a dict."""

    HKEY_CURRENT_USER = "HKCU"
    KEY_SET_VALUE = 2
    REG_SZ = 1

    def __init__(self):
        self.values = {}

    class _Key:
        def __init__(self, path):
            self.path = path

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def OpenKey(self, root, path, reserved=0, access=0):
        return self._Key(path)

    CreateKeyEx = OpenKey

    def QueryValueEx(self, key, name):
        if (key.path, name) not in self.values:
            raise FileNotFoundError(name)
        return self.values[(key.path, name)], self.REG_SZ

    def SetValueEx(self, key, name, reserved, kind, data):
        assert kind == self.REG_SZ
        self.values[(key.path, name)] = data

    def DeleteValue(self, key, name):
        if (key.path, name) not in self.values:
            raise FileNotFoundError(name)
        del self.values[(key.path, name)]


def test_the_toggle_writes_and_removes_the_run_value():
    reg = _Registry()
    assert startup.enabled(reg=reg) is False
    startup.set_enabled(True, command='"C:\\app\\FusedRender.exe" --startup', reg=reg)
    assert reg.values == {
        (r"Software\Microsoft\Windows\CurrentVersion\Run", "FusedRenderDesktop"):
            '"C:\\app\\FusedRender.exe" --startup'
    }
    assert startup.enabled(reg=reg) is True
    startup.set_enabled(False, reg=reg)
    assert startup.enabled(reg=reg) is False
    startup.set_enabled(False, reg=reg)  # already off: not an error


def test_respawn_starts_the_launch_command_outside_the_job(tmp_path):
    payload, python = _installed(tmp_path)
    spawned = []
    startup.respawn(python, spawn=spawned.append)
    assert spawned == [[str((payload / "FusedRender.exe").resolve())]]


# ---- paths ------------------------------------------------------------------

def test_windows_state_is_the_flat_dotdir_and_the_rest_is_local_app_data(tmp_path):
    local = tmp_path / "AppData" / "Local"
    paths = DesktopPaths.discover_windows(env={"LOCALAPPDATA": str(local)}, home=tmp_path)
    root = tmp_path / ".fused-render"
    assert (paths.root, paths.state) == (root, root)
    assert (paths.temp, paths.logs) == (root / "temp", root / "logs")
    assert paths.cache == local / "FusedRender" / "cache"
    assert paths.runtime == local / "FusedRender" / "runtime"


def test_a_missing_local_app_data_falls_back_under_the_dotdir(tmp_path):
    paths = DesktopPaths.discover_windows(env={}, home=tmp_path)
    root = tmp_path / ".fused-render"
    assert (paths.cache, paths.runtime) == (root / "cache", root / "runtime")


def test_the_child_environment_keys_are_the_same_on_every_os(tmp_path):
    windows = DesktopPaths.discover_windows(env={}, home=tmp_path)
    linux = DesktopPaths.under(tmp_path)
    args = ("id", "token", tmp_path)
    assert set(windows.child_environment(*args)) == set(linux.child_environment(*args))


# ---- the console-window policy of the supervised server ---------------------

NO_WINDOW = 0x0800_0000
DESKTOP = {"FUSED_RENDER_DESKTOP_INSTANCE_ID": "x"}


def _popen_class():
    """A stand-in for `subprocess.Popen` that records the creationflags its
    `__init__` receives, so the policy is tested without patching the real
    class under the test process."""

    class FakePopen:
        seen = []

        def __init__(self, *args, **kwargs):
            self.seen.append(kwargs.get("creationflags"))

    return FakePopen


def test_the_policy_is_off_outside_a_supervised_desktop_server():
    popen = _popen_class()
    original = popen.__init__
    assert windows_process.install_no_window_policy({}, NO_WINDOW, popen) is False
    # `subprocess.CREATE_NO_WINDOW` exists only on Windows: without it, off.
    assert windows_process.install_no_window_policy(DESKTOP, None, popen) is (
        hasattr(subprocess, "CREATE_NO_WINDOW"))
    if not hasattr(subprocess, "CREATE_NO_WINDOW"):
        assert popen.__init__ is original


def test_the_policy_adds_no_window_to_every_spawn():
    popen = _popen_class()
    assert windows_process.install_no_window_policy(DESKTOP, NO_WINDOW, popen) is True
    popen(["git"])
    popen(["git"], creationflags=0x200)
    assert popen.seen == [NO_WINDOW, 0x200 | NO_WINDOW]


def test_the_policy_leaves_a_caller_that_chose_its_console_alone():
    popen = _popen_class()
    windows_process.install_no_window_policy(DESKTOP, NO_WINDOW, popen)
    popen(["x"], creationflags=0x8)    # DETACHED_PROCESS
    popen(["x"], creationflags=0x10)   # CREATE_NEW_CONSOLE
    assert popen.seen == [0x8, 0x10]


def test_installing_the_policy_twice_wraps_once():
    popen = _popen_class()
    assert windows_process.install_no_window_policy(DESKTOP, NO_WINDOW, popen) is True
    once = popen.__init__
    assert windows_process.install_no_window_policy(DESKTOP, NO_WINDOW, popen) is True
    assert popen.__init__ is once
