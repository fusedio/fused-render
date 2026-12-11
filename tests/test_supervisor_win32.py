"""The Windows supervisor backend against real Windows.

Everything in `supervisor/_win32/` that decides something is tested on every
OS in `test_supervisor_win32_logic.py`. This file is the other half: the
ctypes calls themselves (named mutex, named pipe, Job Object, the Run key),
which only a Windows kernel can answer for. It runs in CI's
`test-python-windows` job and nowhere else.

Every kernel object here has a name unique to the test, so the tests are safe
beside each other under xdist and beside an installed app on a developer's
machine. Waits are on the exact object the assertion is about (a process
handle, the pipe's own reply), never on a sleep.
"""
import os
import queue
import subprocess
import sys
import textwrap
import threading
import time
import uuid

import pytest

# Before the imports: the supervisor package itself refuses to import on macOS.
if sys.platform != "win32":
    pytest.skip("real Win32 calls", allow_module_level=True)

from fused_render.supervisor import core, protocol  # noqa: E402
from fused_render.supervisor._win32 import _api, instance, job, startup  # noqa: E402
from fused_render.supervisor.paths import DesktopPaths  # noqa: E402

# Liveness bounds: how long a test waits before calling the thing broken. A
# passing run never comes near them.
_LIVENESS_S = 60.0
_LIVENESS_MS = int(_LIVENESS_S * 1000)

_SLEEPER = "import time; time.sleep(120)"


def _names() -> instance.InstanceNames:
    return instance.InstanceNames.with_suffix(f"test-{uuid.uuid4().hex[:12]}")


# ---- identity ---------------------------------------------------------------

def test_the_current_user_has_a_sid():
    sid = _api.current_user_sid()
    assert sid.startswith("S-1-5-") and sid.count("-") >= 3, sid


def test_the_process_list_holds_this_process():
    images = dict(_api.process_images())
    assert os.path.basename(images[os.getpid()]).lower().startswith("python")


# ---- single instance: the mutex ---------------------------------------------

def test_the_first_launch_is_primary_and_the_next_is_secondary():
    names = _names()
    first = instance.acquire(names)
    try:
        assert isinstance(first, instance.PrimaryInstance)
        assert isinstance(instance.acquire(names), instance.SecondaryInstance)
    finally:
        first.release()


def test_a_released_election_can_be_won_again_while_the_process_lives():
    # The relaunch path starts the successor before this process has exited.
    # Releasing the mutex is not enough for that: the handle has to go too, or
    # the name lives on and the successor demotes itself.
    names = _names()
    first = instance.acquire(names)
    first.release()
    first.release()  # idempotent
    second = instance.acquire(names)
    try:
        assert isinstance(second, instance.PrimaryInstance)
    finally:
        second.release()


def test_a_secondary_waits_for_the_primary_to_exit():
    names = _names()
    held, let_go = threading.Event(), threading.Event()
    kinds = []

    def primary():  # a mutex belongs to the thread that acquired it
        inst = instance.acquire(names)
        kinds.append(type(inst))
        held.set()
        let_go.wait(_LIVENESS_S)
        inst.release()

    thread = threading.Thread(target=primary, daemon=True)
    thread.start()
    try:
        assert held.wait(_LIVENESS_S)
        assert kinds == [instance.PrimaryInstance]
        secondary = instance.SecondaryInstance(names)
        with pytest.raises(TimeoutError):
            secondary.wait_for_exit(0.05)  # still held: the wait must give up
    finally:
        let_go.set()
        thread.join(_LIVENESS_S)
    assert not thread.is_alive()
    secondary.wait_for_exit(_LIVENESS_S)  # released: returns


# ---- forwarded opens: the pipe ----------------------------------------------

class _Served:
    """A primary serving its pipe, with a stand-in for the run loop that
    answers every request with `status_for(command)`."""

    def __init__(self, status_for=lambda command: 0):
        self.names = _names()
        self.status_for = status_for
        self.commands = []
        self.logs = []
        self.requests: "queue.Queue[instance.Request]" = queue.Queue()
        self._done = threading.Event()
        self.primary = instance.acquire(self.names)
        assert isinstance(self.primary, instance.PrimaryInstance)
        self.pipe_thread = self.primary.serve(self.requests, self.logs.append)
        self._answerer = threading.Thread(target=self._answer, daemon=True)
        self._answerer.start()

    def _answer(self):
        while not self._done.is_set():
            try:
                request = self.requests.get(timeout=0.05)
            except queue.Empty:
                continue
            self.commands.append(request.command)
            request.response.put(self.status_for(request.command))

    def transact(self, frame: bytes) -> int:
        """Send raw bytes, as a client that is not `SecondaryInstance` would.
        The pipe does not exist between two connections (the server closes and
        recreates it), so "not there yet" is retried until the liveness bound."""
        deadline = time.monotonic() + _LIVENESS_S
        while True:
            try:
                reply = _api.call_pipe(self.names.pipe, frame, 4, 250)
            except OSError:
                reply = b""
            if len(reply) == 4:
                return int.from_bytes(reply, "little")
            assert time.monotonic() < deadline, f"no reply from the pipe; log: {self.logs}"
            time.sleep(0.01)

    def close(self):
        # `stop_serving` is retried, as core._stop_pipe does: one poke can land
        # before the server thread is parked in ConnectNamedPipe.
        deadline = time.monotonic() + _LIVENESS_S
        while self.pipe_thread.is_alive() and time.monotonic() < deadline:
            self.primary.stop_serving()
            self.pipe_thread.join(0.1)
        self._done.set()
        self._answerer.join(_LIVENESS_S)
        self.primary.release()
        assert not self.pipe_thread.is_alive(), self.logs


@pytest.fixture
def served():
    made = []

    def make(**kwargs):
        made.append(_Served(**kwargs))
        return made[-1]

    yield make
    for one in made:
        one.close()


def test_a_second_launch_forwards_its_open_to_the_primary(served):
    primary = served()
    path = r"C:\data\a file with spaces — ø.csv"
    instance.SecondaryInstance(primary.names).send(protocol.Open(path), _LIVENESS_S)
    assert protocol.Open(path) in primary.commands


def test_a_deep_link_arrives_intact(served):
    primary = served()
    link = "fused-render://open?git=https://github.com/o/r&ref=main"
    instance.SecondaryInstance(primary.names).send(protocol.Open(link), _LIVENESS_S)
    assert protocol.Open(link) in primary.commands


def test_a_rejected_command_is_not_a_timeout(served):
    primary = served(status_for=lambda command: 1)
    with pytest.raises(instance.CommandRejected):
        instance.SecondaryInstance(primary.names).send(protocol.OpenHome(), _LIVENESS_S)


def test_a_hostile_frame_is_refused_and_the_pipe_keeps_serving(served):
    primary = served()
    assert primary.transact(b"definitely not a protocol frame") == 1
    assert primary.commands == []  # never reached the run loop
    assert primary.transact(protocol.encode(protocol.OpenHome())) == 0
    assert primary.pipe_thread.is_alive()


def test_shutdown_for_upgrade_ends_the_pipe_server(served):
    primary = served()
    instance.SecondaryInstance(primary.names).send(protocol.ShutdownForUpgrade(), _LIVENESS_S)
    primary.pipe_thread.join(_LIVENESS_S)
    assert not primary.pipe_thread.is_alive()


def test_core_forwards_through_the_real_backend(served, monkeypatch):
    # core.run() as a second launch: elected secondary by the real mutex, it
    # sends over the real pipe and returns without starting anything.
    primary = served()
    monkeypatch.setattr(instance.InstanceNames, "current_user",
                        classmethod(lambda cls: primary.names))
    target = os.path.abspath(__file__)
    core.run(protocol.Open(target))
    assert protocol.Open(target) in primary.commands


def test_core_shutdown_for_upgrade_with_nothing_running_is_a_clean_no_op(monkeypatch):
    names = _names()
    monkeypatch.setattr(instance.InstanceNames, "current_user", classmethod(lambda cls: names))
    core.run(protocol.ShutdownForUpgrade())
    # ...and it let go of the election on its way out.
    again = instance.acquire(names)
    try:
        assert isinstance(again, instance.PrimaryInstance)
    finally:
        again.release()


# ---- the supervised tree: the Job Object ------------------------------------

def _script(tmp_path, name, body):
    path = tmp_path / name
    path.write_text(_PUBLISH + textwrap.dedent(body), encoding="utf-8")
    return str(path)


def _read_pids(path) -> list[int]:
    """The pids a child script published (written whole, then renamed in)."""
    deadline = time.monotonic() + _LIVENESS_S
    while not os.path.exists(path):
        assert time.monotonic() < deadline, f"the child never wrote {path}"
        time.sleep(0.02)
    with open(path, encoding="utf-8") as f:
        return [int(pid) for pid in f.read().split()]


_QUERY = _api.SYNCHRONIZE | _api.PROCESS_QUERY_LIMITED_INFORMATION

# Prepended to every child script: publish pids whole (write, then rename),
# so the test never reads a half-written file.
_PUBLISH = textwrap.dedent("""
    import os

    def publish(path, *pids):
        with open(path + ".tmp", "w", encoding="utf-8") as f:
            f.write(" ".join(str(pid) for pid in pids))
        os.replace(path + ".tmp", path)
""")


def test_a_job_has_the_limits_the_guarantee_rests_on():
    one, two = job.Job(), job.Job()
    try:
        assert one.handle != two.handle
        assert _api.job_limit_flags(one.handle) == job.JOB_LIMIT_FLAGS
        assert _api.job_limit_flags(two.handle) == job.JOB_LIMIT_FLAGS
    finally:
        one.close()
        two.close()
    one.close()  # idempotent


def test_the_child_runs_with_its_output_in_the_log_and_utf8_on(tmp_path):
    log = tmp_path / "logs" / "server-console.log"
    script = _script(tmp_path, "child.py", """
        import os, sys
        print("utf8=" + os.environ.get("PYTHONUTF8", ""), "marker=" + os.environ["MARKER"])
        print("to stderr", file=sys.stderr)
    """)
    owner = job.Job()
    try:
        process = owner.spawn(sys.executable, [script], environment={"MARKER": "ø"}, output=log)
        # A child that was never resumed would never exit.
        assert process.wait(_LIVENESS_MS), "the supervised child did not run to completion"
    finally:
        owner.close()
    text = log.read_text(encoding="utf-8")
    assert "utf8=1 marker=ø" in text
    assert "to stderr" in text


def test_closing_the_job_kills_the_child_and_its_grandchild(tmp_path):
    pidfile = str(tmp_path / "pids")
    script = _script(tmp_path, "tree.py", f"""
        import os, subprocess, sys, time
        grandchild = subprocess.Popen([sys.executable, "-c", {_SLEEPER!r}])
        publish(sys.argv[1], os.getpid(), grandchild.pid)
        time.sleep(120)
    """)
    owner = job.Job()
    handles = []
    try:
        owner.spawn(sys.executable, [script, pidfile], output=tmp_path / "tree.log")
        # Handles taken while both are alive pin the two process objects, so
        # "exited" below is about these processes and not a reused pid.
        handles = [_api.open_process(pid, _QUERY) for pid in _read_pids(pidfile)]
        assert [_api.process_in_job(h, owner.handle) for h in handles] == [True, True]
        assert [_api.wait(h, 0) for h in handles] == [_api.WAIT_TIMEOUT] * 2

        owner.close()

        assert [_api.wait(h, _LIVENESS_MS) for h in handles] == [_api.WAIT_OBJECT_0] * 2
    finally:
        owner.close()
        for handle in handles:
            _api.close_handle(handle)


def test_a_breakaway_child_is_outside_the_job_and_survives_it(tmp_path):
    # What the updater relies on: the installer is started from inside the
    # supervised tree and must outlive the app it replaces.
    pidfile = str(tmp_path / "pids")
    script = _script(tmp_path, "breakaway.py", f"""
        import os, sys, time
        from fused_render.supervisor._win32.job import spawn_breakaway
        escaped = spawn_breakaway([sys.executable, "-c", {_SLEEPER!r}])
        publish(sys.argv[1], os.getpid(), escaped.pid)
        time.sleep(120)
    """)
    owner = job.Job()
    handles, escaped_pid = [], None
    try:
        owner.spawn(sys.executable, [script, pidfile], output=tmp_path / "breakaway.log")
        child_pid, escaped_pid = _read_pids(pidfile)
        handles = [_api.open_process(pid, _QUERY) for pid in (child_pid, escaped_pid)]
        child, escaped = handles
        assert _api.process_in_job(child, owner.handle) is True
        assert _api.process_in_job(escaped, owner.handle) is False

        owner.close()

        assert _api.wait(child, _LIVENESS_MS) == _api.WAIT_OBJECT_0
        assert _api.wait(escaped, 0) == _api.WAIT_TIMEOUT  # still running
    finally:
        owner.close()
        if escaped_pid is not None:
            _api.terminate_pid(escaped_pid)
        for handle in handles:
            _api.close_handle(handle)


def test_a_breakaway_spawn_from_outside_any_job_of_ours_just_starts(tmp_path):
    # The relaunch path calls this from the supervisor itself, which is not in
    # its own job. Whatever job the test runner is in, the child must start.
    marker = tmp_path / "ran"
    script = _script(tmp_path, "touch.py", """
        import sys
        open(sys.argv[1], "w", encoding="utf-8").close()
    """)
    process = job.spawn_breakaway([sys.executable, script, str(marker)])
    assert process.wait(_LIVENESS_S) == 0
    assert marker.exists()


# ---- autostart: the Run key -------------------------------------------------

def test_the_run_key_toggle_round_trips():
    name = f"FusedRenderDesktopTest-{uuid.uuid4().hex[:12]}"
    command = f'"{sys.executable}" -m fused_render.supervisor --startup'
    try:
        assert startup.enabled(value_name=name) is False
        startup.set_enabled(True, value_name=name, command=command)
        assert startup.enabled(value_name=name) is True

        import winreg

        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, startup._RUN_KEY) as key:
            assert winreg.QueryValueEx(key, name) == (command, winreg.REG_SZ)

        startup.set_enabled(False, value_name=name)
        assert startup.enabled(value_name=name) is False
        startup.set_enabled(False, value_name=name)  # already off: not an error
    finally:
        startup.set_enabled(False, value_name=name)


def test_the_real_run_value_names_a_program_that_exists():
    # No registry write: only what set_enabled(True) WOULD store on this box.
    program = startup.run_value().split('"')[1]
    assert os.path.isfile(program), program


# ---- paths ------------------------------------------------------------------

def test_discover_puts_state_in_the_home_dotdir_and_cache_in_local_app_data(tmp_path, monkeypatch):
    home, local = tmp_path / "home", tmp_path / "local"
    monkeypatch.setenv("USERPROFILE", str(home))  # what Path.home() reads on Windows
    monkeypatch.setenv("LOCALAPPDATA", str(local))
    paths = DesktopPaths.discover()
    assert paths.state == home / ".fused-render"
    assert paths.logs == home / ".fused-render" / "logs"
    assert paths.cache == local / "FusedRender" / "cache"
    assert paths.runtime == local / "FusedRender" / "runtime"
    paths.create()
    assert all(p.is_dir() for p in (paths.state, paths.cache, paths.runtime, paths.temp, paths.logs))


# ---- the entry point --------------------------------------------------------

def _run_python(code, tmp_path):
    env = {**os.environ, "USERPROFILE": str(tmp_path), "LOCALAPPDATA": str(tmp_path / "local")}
    return subprocess.run([sys.executable, "-c", textwrap.dedent(code)], env=env,
                          capture_output=True, text=True, encoding="utf-8", timeout=180)


def test_the_backend_dispatch_selects_the_windows_backend(tmp_path):
    out = _run_python("""
        from fused_render.supervisor import _backend, core
        assert _backend.Job.__module__ == "fused_render.supervisor._win32.job", _backend.Job
        assert _backend.instance.__name__ == "fused_render.supervisor._win32.instance"
        assert _backend.PYTHON_FLAGS == ("-X", "utf8")
        assert _backend.windows.__name__ == "fused_render.supervisor._win32.windows"
        assert _backend.windows.WindowHost.host_module == "fused_render.supervisor._win32.window_host"
        assert core._can_relaunch()
        print("ok")
    """, tmp_path)
    assert out.returncode == 0 and out.stdout.strip() == "ok", out.stderr


def test_a_broken_supervisor_import_shows_a_message_box_and_exits_1(tmp_path):
    # The failure happens at fused_render.supervisor.__main__ module level,
    # before main() exists, in a process with no console: it must not be an
    # invisible exit. A fresh interpreter, because it is a load-time effect and
    # MessageBoxW has to be stubbed before the module runs.
    out = _run_python("""
        import ctypes, sys
        sys.modules["fused_render.supervisor.protocol"] = None   # import fails
        calls = []
        ctypes.windll.user32.MessageBoxW = lambda *a: calls.append(a) or 1
        try:
            import fused_render.supervisor.__main__
        except SystemExit as e:
            print(e.code == 1 and len(calls) == 1 and "could not start" in calls[0][1])
            sys.exit(0)
        print(False)
    """, tmp_path)
    assert out.returncode == 0 and out.stdout.strip() == "True", out.stderr
    assert (tmp_path / ".fused-render" / "logs" / "supervisor.log").is_file(), (
        "the import-failure log must land in the redirected home, not the real one")
