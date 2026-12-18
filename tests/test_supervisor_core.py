"""Platform-neutral supervisor loop contract: tray actions dispatched via
`_safe_call` must run OFF the main loop, never on the thread that services
pipe_requests.

This imports `fused_render.supervisor.core` directly (no platform gate): the
`_spawn_call`/`_safe_call` helpers under test are platform-neutral, so on Linux
CI — where a supervisor backend exists — core imports cleanly and these tests
run. Where no backend exists for the running OS (e.g. darwin) the import raises
at module load; we skip rather than ERROR at collection, matching the sibling
convention in tests/test_supervisor_linux_instance.py.
"""
import os
import queue
import sys
import threading
import time
import types
from pathlib import Path

import pytest

try:
    from fused_render.supervisor import core, protocol
except Exception:  # noqa: BLE001 - no supervisor backend on this OS (e.g. darwin)
    core = None
    protocol = None

pytestmark = pytest.mark.skipif(core is None, reason="no supervisor backend on this OS")


class _Paths:
    """Minimal stand-in for DesktopPaths: `_safe_call` only ever touches
    `.log(msg)`."""

    def __init__(self):
        self.messages = []

    def log(self, message):
        self.messages.append(message)


def test_spawn_call_never_blocks_the_loop_thread():
    # Bugbot: OPEN_LOGS called `_safe_call` DIRECTLY on the loop
    # thread. On Linux, `ui.open_path` -> `_xdg_open` now waits up to 5s on the
    # child, so a slow/foreground xdg-open blocked the loop that services
    # pipe_requests — a concurrent ShutdownForUpgrade could then time out inside
    # the IPC server's 20s window. `_spawn_call` must return immediately and run
    # the action off-loop, exactly like `_spawn_exit_confirm`.
    started = threading.Event()
    release = threading.Event()
    ran = queue.Queue()

    def blocking_action():
        started.set()
        release.wait(5)
        ran.put(True)

    paths = _Paths()
    core._spawn_call(paths, blocking_action)  # must return without blocking

    assert started.wait(5)  # the action began on its own thread
    assert ran.empty()      # ...but the loop thread is free while it blocks

    release.set()
    assert ran.get(timeout=5) is True


def _free_port() -> int:
    import socket

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_available_port_prefers_branch_base_then_next(monkeypatch):
    # The desktop server binds the branch base (1777 for a shipped build) so its
    # origin — and the browser tabs / per-origin localStorage keyed to it —
    # survives a restart, instead of the old ephemeral :0 that moved every launch.
    import socket

    base = _free_port()
    monkeypatch.setattr(core, "branch_port", lambda: base)
    assert core._available_port() == base  # base free -> reuse it
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as taken:
        taken.bind(("127.0.0.1", base))
        taken.listen()  # a live listener answers the connect probe -> in use
        assert core._available_port() == base + 1  # base taken -> next in range


# ---- tray UNINSTALL: confirm -> deintegrate -> TRAY_EXIT ----------------------


class _FakeProcess:
    """Stand-in for the supervised server process: `wait(0)` reports "still
    running" (0) until `die_after` loop polls have passed, then "exited" (1) so
    the run loop terminates deterministically in a declined-uninstall test."""

    def __init__(self, die_after=None):
        self.calls = 0
        self.die_after = die_after

    def wait(self, timeout):
        self.calls += 1
        if self.die_after is not None and self.calls > self.die_after:
            return 1  # truthy: the server exited
        return 0  # falsy: still running


def test_uninstall_confirmed_deintegrates_and_exits(monkeypatch):
    monkeypatch.setattr(core.ui, "confirm_uninstall", lambda: True)
    deintegrated = []
    monkeypatch.setattr(core, "deintegrate", lambda paths: deintegrated.append(paths))

    paths = _Paths()
    tray_actions = queue.Queue()
    tray_actions.put(core.tray.TrayAction.UNINSTALL)
    process = _FakeProcess()  # never dies on its own

    reason, upgrade = core._event_loop(
        9000, process, paths, tray_actions, queue.Queue()
    )

    assert reason is core._ExitReason.TRAY_EXIT
    assert upgrade is None
    assert deintegrated == [paths]  # the backend hook ran, with paths


def test_uninstall_declined_neither_deintegrates_nor_exits(monkeypatch):
    monkeypatch.setattr(core.ui, "confirm_uninstall", lambda: False)
    deintegrated = []
    monkeypatch.setattr(core, "deintegrate", lambda paths: deintegrated.append(paths))

    paths = _Paths()
    tray_actions = queue.Queue()
    tray_actions.put(core.tray.TrayAction.UNINSTALL)
    process = _FakeProcess(die_after=6)  # loop continues, then the server exits

    reason, _upgrade = core._event_loop(
        9000, process, paths, tray_actions, queue.Queue()
    )

    # A declined uninstall must NOT deintegrate and must NOT be a TRAY_EXIT: the
    # loop resumed and only ended because the fake server later died.
    assert deintegrated == []
    assert reason is core._ExitReason.SERVER_DIED


def test_uninstall_confirmed_exits_cleanly_without_deintegrate_hook(monkeypatch):
    # On a backend with no deintegrate hook, a confirmed uninstall still tears
    # down cleanly (guarded call) rather than raising AttributeError.
    monkeypatch.setattr(core.ui, "confirm_uninstall", lambda: True)
    monkeypatch.setattr(core, "deintegrate", None)

    paths = _Paths()
    tray_actions = queue.Queue()
    tray_actions.put(core.tray.TrayAction.UNINSTALL)

    reason, _upgrade = core._event_loop(
        9000, _FakeProcess(), paths, tray_actions, queue.Queue()
    )

    assert reason is core._ExitReason.TRAY_EXIT


def test_uninstall_and_exit_both_confirmed_still_deintegrates(monkeypatch):
    # Bugbot regression: with BOTH the Exit and Uninstall dialogs confirmed,
    # the confirmed uninstall must still deintegrate. Uninstall is the superset
    # (it must clean up first) and is polled before exit, so a plain exit can't
    # win the race and silently skip the cleanup the user asked for.
    monkeypatch.setattr(core.ui, "confirm_exit", lambda: True)
    monkeypatch.setattr(core.ui, "confirm_uninstall", lambda: True)
    deintegrated = []
    monkeypatch.setattr(core, "deintegrate", lambda paths: deintegrated.append(paths))

    paths = _Paths()
    tray_actions = queue.Queue()
    tray_actions.put(core.tray.TrayAction.EXIT)
    tray_actions.put(core.tray.TrayAction.UNINSTALL)
    process = _FakeProcess()  # never dies on its own

    reason, _upgrade = core._event_loop(
        9000, process, paths, tray_actions, queue.Queue()
    )

    assert reason is core._ExitReason.TRAY_EXIT
    assert deintegrated == [paths]  # cleanup ran despite exit also being confirmed


# ---- fused-render://relaunch (Task 5, Linux) ----------------------------------


class _FakeStartupWithAppImage:
    """Stand-in for the Linux `startup` module: has `appimage_path()`, the
    capability probe both `_open_command` and `_respawn_after_relaunch` use to
    tell a backend with the hook from one without."""

    def __init__(self, path="/opt/FusedRender/FusedRender.AppImage"):
        self._path = path

    def appimage_path(self):
        return self._path


class _FakeStartupNoAppImage:
    """Stand-in for a `startup` module without the hook: `enabled()` only, no
    `appimage_path` attribute at all."""

    def enabled(self):
        return False


def test_open_command_signals_relaunch_on_linux_backend(monkeypatch):
    # The Linux capability probe (appimage_path present) + a relaunch queue:
    # a bare fused-render://relaunch link puts on the queue and opens no tab,
    # instead of tearing the process down from this call's own thread.
    monkeypatch.setattr(core, "startup", _FakeStartupWithAppImage())
    opened = []
    monkeypatch.setattr(core, "_open_browser", lambda url, token=None: opened.append(url))
    relaunch = queue.Queue()

    core._open_command(9000, protocol.Open("fused-render://relaunch"), relaunch)

    assert relaunch.get_nowait() is None
    assert opened == []


def test_open_command_relaunch_is_noop_without_appimage_path_hook(monkeypatch):
    # No appimage_path hook: a relaunch link
    # degrades to exactly the same no-tab no-op as fused-render://launch —
    # the queue is never signalled, so run() never attempts a respawn.
    monkeypatch.setattr(core, "startup", _FakeStartupNoAppImage())
    opened = []
    monkeypatch.setattr(core, "_open_browser", lambda url, token=None: opened.append(url))
    relaunch = queue.Queue()

    core._open_command(9000, protocol.Open("fused-render://relaunch"), relaunch)

    assert relaunch.empty()
    assert opened == []


def test_open_command_leaves_fda_relaunch_untouched(monkeypatch):
    # ?reason=fda (is_fda_relaunch_url) is a DIFFERENT, disjoint URL form from
    # the bare relaunch link (is_relaunch_url) — it must never signal the
    # queue, matching "leave ?reason=fda alone" (it falls through to the
    # is_launch_url branch below it, same as before Task 5).
    monkeypatch.setattr(core, "startup", _FakeStartupWithAppImage())
    opened = []
    monkeypatch.setattr(core, "_open_browser", lambda url, token=None: opened.append(url))
    relaunch = queue.Queue()

    core._open_command(
        9000, protocol.Open("fused-render://relaunch?reason=fda"), relaunch
    )

    assert relaunch.empty()


def test_event_loop_returns_relaunch_reason_for_forwarded_relaunch_link(monkeypatch):
    # A relaunch link forwarded over the pipe (the realistic path: a
    # secondary instance relays the OS-delivered deep link to the primary) —
    # the loop must return _ExitReason.RELAUNCH once _open_command's worker
    # thread signals the queue it owns, without teardown running from that
    # worker thread.
    monkeypatch.setattr(core, "startup", _FakeStartupWithAppImage())
    monkeypatch.setattr(core, "_open_browser", lambda url, token=None: None)

    paths = _Paths()
    tray_actions = queue.Queue()
    pipe_requests = queue.Queue()
    response = queue.Queue()
    pipe_requests.put(
        core.instance.Request(protocol.Open("fused-render://relaunch"), response)
    )

    reason, upgrade = core._event_loop(
        9000, _FakeProcess(), paths, tray_actions, pipe_requests
    )

    assert reason is core._ExitReason.RELAUNCH
    assert upgrade is None


def test_respawn_after_relaunch_exits_quietly_without_an_appimage(monkeypatch):
    # Not running from an AppImage at all (an unpackaged dev supervisor) —
    # appimage_path() itself returns None: nothing to Popen, no error either.
    monkeypatch.setattr(core, "startup", _FakeStartupWithAppImage(path=None))
    spawned = []
    monkeypatch.setattr(core.subprocess, "Popen", lambda *a, **kw: spawned.append((a, kw)))

    core._respawn_after_relaunch(_Paths())  # must not raise

    assert spawned == []


def test_respawn_after_relaunch_exits_quietly_without_the_hook(monkeypatch):
    # No appimage_path hook at all — same "nothing to
    # respawn, just exit" outcome as the no-AppImage case above.
    monkeypatch.setattr(core, "startup", _FakeStartupNoAppImage())
    spawned = []
    monkeypatch.setattr(core.subprocess, "Popen", lambda *a, **kw: spawned.append((a, kw)))

    core._respawn_after_relaunch(_Paths())  # must not raise

    assert spawned == []


# ---- run(): the relaunch respawn must not race the election flock -----------


class _FakePrimaryInstance:
    """Stand-in for `instance.PrimaryInstance`: never a SecondaryInstance (so
    `run()` takes the primary branch), records `release()` calls so tests can
    assert it happens BEFORE the respawn's Popen."""

    def __init__(self, calls):
        self._calls = calls

    def serve(self, requests, log=None):
        return threading.Thread(target=lambda: None)

    def release(self):
        self._calls.append("release")


class _FakeRunPaths:
    state = Path("/nonexistent")  # no prefs.json there -> preference_enabled() default True

    @classmethod
    def discover(cls) -> "_FakeRunPaths":
        return cls()

    def create(self) -> None:
        pass

    def log(self, message) -> None:
        pass


class _FakeTrayHandle:
    """Stand-in for `tray.TrayHandle`. Carries `set_update_available` because
    `run()` passes it to the backend's `update` module whenever there is one
    (Windows): a fake without it raises AttributeError the moment that branch
    runs."""

    actions = queue.Queue()

    def __init__(self):
        self.update_calls = []

    def stop(self) -> None:
        pass

    def set_update_available(self, version: str) -> None:
        self.update_calls.append(version)


class _FakeUpdateModule:
    """Stand-in for the backend's optional `update` module: calls `notify`
    synchronously, so a test sees the real callable
    (`tray_handle.set_update_available`) get invoked instead of merely
    skipping past the `update is not None` branch."""

    def __init__(self):
        self.checked = threading.Event()

    def start_auto_checks(self, paths, notify) -> None:
        notify("9.9.9")

    def check(self, paths) -> None:
        self.checked.set()


def _patch_run_up_to_the_event_loop(monkeypatch, calls, *, teardown):
    """Stub out every collaborator `run()` touches before and after
    `_event_loop` so the primary-instance branch runs for real, down to the
    finally block under test, without spawning a real server, tray or pipe.

    Installs a fake `update` module too, so `run()` takes the
    `update is not None` branch on every OS, not only where the real backend
    supplies one."""
    monkeypatch.setattr(core, "update", _FakeUpdateModule())
    inst = _FakePrimaryInstance(calls)
    monkeypatch.setattr(core.instance, "acquire", lambda names: inst)
    monkeypatch.setattr(core, "DesktopPaths", _FakeRunPaths)
    monkeypatch.setattr(core, "_spawn_desktop_integration", lambda paths: None)
    monkeypatch.setattr(core, "_start_ready_server",
                        lambda paths, token: (object(), object(), 9000))
    monkeypatch.setattr(core, "_spawn_open", lambda *a, **kw: None)
    monkeypatch.setattr(core.startup, "enabled", lambda: False)

    tray_handles = []

    def _start_tray(*a, **kw):
        handle = _FakeTrayHandle()
        tray_handles.append(handle)
        return handle

    monkeypatch.setattr(core.tray, "start", _start_tray)
    monkeypatch.setattr(core, "_event_loop",
                        lambda *a, **kw: (core._ExitReason.RELAUNCH, None))
    monkeypatch.setattr(core, "_teardown", teardown)
    monkeypatch.setattr(core, "_respawn_after_relaunch",
                        lambda paths: calls.append("respawn"))
    return inst, tray_handles


def test_relaunch_releases_the_lock_before_respawning(monkeypatch):
    # `PrimaryInstance.release()` is otherwise only called from the early
    # ShutdownForUpgrade branch — without releasing it here too, the flock
    # stays held for as long as this interpreter takes to unwind, and the
    # freshly-spawned AppImage can lose the race for it (see the module's
    # `_respawn_after_relaunch`/`run()` for the full story). The lock must
    # come off BEFORE the respawn is attempted, not after.
    calls = []
    _inst, tray_handles = _patch_run_up_to_the_event_loop(
        monkeypatch, calls, teardown=lambda *a, **kw: None)

    core.run(protocol.Open("fused-render://relaunch"))

    assert calls == ["release", "respawn"]
    assert tray_handles[0].update_calls == ["9.9.9"]


def test_relaunch_still_respawns_when_teardown_raises_supervisor_stopped_error(monkeypatch):
    # By the time `_teardown` can raise SupervisorStoppedError (the process
    # tree would not stop), the tray, pipe and graceful-shutdown request have
    # already run — only the child failing to actually exit is left. A
    # relaunch must still bring the new AppImage up rather than quitting with
    # nothing to show for it; the error still propagates afterwards, exactly
    # as it would for any other exit reason.
    calls = []

    def teardown(*a, **kw):
        raise core.SupervisorStoppedError("Python process tree did not stop")

    _inst, tray_handles = _patch_run_up_to_the_event_loop(
        monkeypatch, calls, teardown=teardown)

    with pytest.raises(core.SupervisorStoppedError):
        core.run(protocol.Open("fused-render://relaunch"))

    assert calls == ["release", "respawn"]


# ---- optional backend hooks the Windows backend supplies --------------------


class _FakeStartupWithRespawn:
    """Stand-in for the Windows `startup` module: no `appimage_path`, but a
    `respawn()` that starts the successor itself (outside the Job Object)."""

    def __init__(self, error=None):
        self.calls = 0
        self._error = error

    def respawn(self):
        self.calls += 1
        if self._error:
            raise self._error


def test_open_command_signals_relaunch_when_the_backend_can_respawn(monkeypatch):
    monkeypatch.setattr(core, "startup", _FakeStartupWithRespawn())
    monkeypatch.setattr(core, "_open_browser", lambda url, token=None: pytest.fail(url))
    relaunch = queue.Queue()

    core._open_command(9000, protocol.Open("fused-render://relaunch"), relaunch)

    assert relaunch.get_nowait() is None


def test_respawn_after_relaunch_uses_the_backend_respawn_hook(monkeypatch):
    startup = _FakeStartupWithRespawn()
    monkeypatch.setattr(core, "startup", startup)
    monkeypatch.setattr(core.subprocess, "Popen", lambda *a, **kw: pytest.fail("core spawned"))

    core._respawn_after_relaunch(_Paths())

    assert startup.calls == 1


def test_a_failed_backend_respawn_is_logged_not_raised(monkeypatch):
    monkeypatch.setattr(core, "startup", _FakeStartupWithRespawn(OSError("no launcher")))
    paths = _Paths()

    core._respawn_after_relaunch(paths)

    assert paths.messages == ["relaunch respawn failed: no launcher"]


def test_primary_shutdown_for_upgrade_runs_the_reap_hook(monkeypatch):
    # No primary was running, so this launch is elected. Detached workers can
    # still hold the install directory open; a backend with the hook sweeps.
    calls = []
    inst = _FakePrimaryInstance(calls)
    monkeypatch.setattr(core.instance, "acquire", lambda names: inst)
    monkeypatch.setattr(core.instance, "reap_payload_processes",
                        lambda timeout: calls.append(("reap", timeout)), raising=False)

    core.run(protocol.ShutdownForUpgrade())

    assert calls == ["release", ("reap", 20.0)]


def test_a_reap_timeout_fails_the_shutdown(monkeypatch):
    # The installer reads the exit code: a sweep that could not clear the
    # directory must not report a clean shutdown.
    inst = _FakePrimaryInstance([])
    monkeypatch.setattr(core.instance, "acquire", lambda names: inst)

    def boom(timeout):
        raise TimeoutError("processes under the installed payload did not stop")

    monkeypatch.setattr(core.instance, "reap_payload_processes", boom, raising=False)
    with pytest.raises(TimeoutError):
        core.run(protocol.ShutdownForUpgrade())


class _FakeJob:
    def __init__(self):
        self.spawned = None

    def spawn(self, python, arguments, environment=None, output=None):
        self.spawned = arguments
        return object()


def _server_arguments(monkeypatch, tmp_path):
    monkeypatch.setattr(core, "_window_host_environment", lambda paths: {})
    job = _FakeJob()
    core._start_server(job, core.DesktopPaths.under(tmp_path), 9000, "token")
    return job.spawned


def test_the_server_gets_the_backends_interpreter_flags(monkeypatch, tmp_path):
    # `-I` makes the interpreter ignore PYTHONUTF8, so the Windows backend asks
    # for UTF-8 mode with a flag, which has to come before `-m`.
    monkeypatch.setattr(core._backend, "PYTHON_FLAGS", ("-X", "utf8"), raising=False)
    arguments = _server_arguments(monkeypatch, tmp_path)
    assert arguments[:5] == ["-I", "-X", "utf8", "-m", "fused_render.cli"]


def test_the_server_command_is_unchanged_without_interpreter_flags(monkeypatch, tmp_path):
    monkeypatch.delattr(core._backend, "PYTHON_FLAGS", raising=False)
    arguments = _server_arguments(monkeypatch, tmp_path)
    assert arguments == ["-I", "-m", "fused_render.cli", "serve", "--no-browser",
                         "--port", "9000"]


class _ExitedProcess:
    def wait(self, timeout_ms):
        return True


def _run_tray_action(monkeypatch, action):
    """One pass of the event loop with `action` queued; the loop then ends
    because the fake server has exited."""
    tray_actions = queue.Queue()
    tray_actions.put(action)
    reason, _ = core._event_loop(9000, _ExitedProcess(), _Paths(), tray_actions, queue.Queue())
    assert reason is core._ExitReason.SERVER_DIED


def test_check_updates_runs_the_backend_update_check_off_the_loop(monkeypatch):
    update = _FakeUpdateModule()
    monkeypatch.setattr(core, "update", update)
    _run_tray_action(monkeypatch, core.tray.TrayAction.CHECK_UPDATES)
    assert update.checked.wait(10)


def test_check_updates_is_ignored_without_an_update_module(monkeypatch):
    monkeypatch.setattr(core, "update", None)
    _run_tray_action(monkeypatch, core.tray.TrayAction.CHECK_UPDATES)  # must not raise


def test_default_apps_opens_the_backends_settings_page(monkeypatch):
    opened = threading.Event()
    monkeypatch.setattr(core.ui, "open_default_apps", opened.set, raising=False)
    _run_tray_action(monkeypatch, core.tray.TrayAction.DEFAULT_APPS)
    assert opened.wait(10)


def test_default_apps_is_ignored_where_the_backend_has_none(monkeypatch):
    monkeypatch.delattr(core.ui, "open_default_apps", raising=False)
    _run_tray_action(monkeypatch, core.tray.TrayAction.DEFAULT_APPS)  # must not raise


# ---- native-window host routing (Linux backend only; core._window_host) ----

@pytest.fixture(autouse=True)
def _reset_host_globals():
    """`_host_paths`/`_host_port`/`_host_starting`/`_host_stopping` are
    module-level state the background host start writes to outside of
    `run()` — reset around every test in this file so one test's host-start
    attempt can't leak into the next."""
    yield
    core._host_paths = None
    core._host_port = None
    core._host_starting = False
    core._host_stopping = False
    core._host_attempt_done.set()
    core._window_host = None
    core._activation = None


class _FakeHost:
    def __init__(self, shows):
        self.shows, self.opened = shows, []

    def open(self, url, activation_token=None):
        self.opened.append(url)
        return self.shows


def test_open_browser_prefers_the_window_host(monkeypatch):
    monkeypatch.delenv("FUSED_RENDER_SUPERVISOR_NO_BROWSER", raising=False)
    host = _FakeHost(True)
    tabs = []
    monkeypatch.setattr(core, "_window_host", host)
    monkeypatch.setattr(core.ui, "open_url", lambda url, *_: tabs.append(url))
    core._open_browser("http://127.0.0.1:1/")
    assert host.opened == ["http://127.0.0.1:1/"] and tabs == []


def test_open_browser_falls_back_when_the_host_declines(monkeypatch):
    monkeypatch.delenv("FUSED_RENDER_SUPERVISOR_NO_BROWSER", raising=False)
    tabs = []
    monkeypatch.setattr(core, "_window_host", _FakeHost(False))
    monkeypatch.setattr(core.ui, "open_url", lambda url, *_: tabs.append(url))
    core._open_browser("http://127.0.0.1:1/")
    assert tabs == ["http://127.0.0.1:1/"]


def test_open_browser_hands_the_token_to_the_tab_it_falls_back_to(monkeypatch):
    monkeypatch.delenv("FUSED_RENDER_SUPERVISOR_NO_BROWSER", raising=False)
    tabs = []
    monkeypatch.setattr(core, "_window_host", _FakeHost(False))
    monkeypatch.setattr(core.ui, "open_url", lambda url, token=None: tabs.append((url, token)))
    core._open_browser("http://127.0.0.1:1/", "tok-1")
    assert tabs == [("http://127.0.0.1:1/", "tok-1")]


def test_open_browser_without_a_host_is_the_old_behaviour(monkeypatch):
    monkeypatch.delenv("FUSED_RENDER_SUPERVISOR_NO_BROWSER", raising=False)
    tabs = []
    monkeypatch.setattr(core, "_window_host", None)
    monkeypatch.setattr(core.ui, "open_url", lambda url, *_: tabs.append(url))
    core._open_browser("http://x/")
    assert tabs == ["http://x/"]


def test_a_crashing_host_start_never_escapes_run(monkeypatch):
    paths = _Paths()

    class Boom:
        class WindowHost:
            def __init__(self, *a):
                raise RuntimeError("kaboom")

    monkeypatch.setattr(core._backend, "windows", Boom, raising=False)
    monkeypatch.setattr(core, "_window_host", None)
    core._start_window_host(paths, 1)
    assert core._window_host is None and "kaboom" in paths.messages[0]


def test_stop_window_host_stops_and_clears(monkeypatch):
    stopped = []

    class H:
        def stop(self):
            stopped.append(1)

    monkeypatch.setattr(core, "_window_host", H())
    core._stop_window_host()
    core._stop_window_host()
    assert stopped == [1] and core._window_host is None


def test_open_browser_forwards_the_activation_token(monkeypatch):
    monkeypatch.delenv("FUSED_RENDER_SUPERVISOR_NO_BROWSER", raising=False)
    host = _FakeHost(True)
    tokens = []
    host.open = lambda url, activation_token=None: (tokens.append(activation_token), True)[1]
    monkeypatch.setattr(core, "_window_host", host)
    core._open_browser("http://127.0.0.1:1/", "xdg-token-1")
    assert tokens == ["xdg-token-1"]


def test_activation_token_prefers_xdg_over_desktop_startup_id(monkeypatch):
    monkeypatch.delenv("XDG_ACTIVATION_TOKEN", raising=False)
    monkeypatch.delenv("DESKTOP_STARTUP_ID", raising=False)
    core._claim_activation_token()
    assert core._activation_token() is None
    monkeypatch.setenv("DESKTOP_STARTUP_ID", "legacy-id")
    core._claim_activation_token()
    assert core._activation_token() == "legacy-id"
    monkeypatch.setenv("XDG_ACTIVATION_TOKEN", "new-token")
    monkeypatch.setenv("DESKTOP_STARTUP_ID", "legacy-id")
    core._claim_activation_token()
    assert core._activation_token() == "new-token"


def test_activation_token_leaves_the_environment_and_is_spent_once(monkeypatch):
    """Claimed before anything is spawned, so no child inherits it; the
    first open spends it and later opens send none."""
    monkeypatch.setenv("XDG_ACTIVATION_TOKEN", "xdg-token")
    monkeypatch.setenv("DESKTOP_STARTUP_ID", "legacy-id")
    core._claim_activation_token()
    assert "XDG_ACTIVATION_TOKEN" not in os.environ
    assert "DESKTOP_STARTUP_ID" not in os.environ
    assert core._activation_token() == "xdg-token"
    assert core._activation_token() is None


def test_run_claims_the_activation_token_before_anything_else(monkeypatch):
    order = []
    monkeypatch.setattr(core, "_claim_activation_token", lambda: order.append("claim"))
    def stop(cmd):
        order.append("next")
        raise SystemExit
    monkeypatch.setattr(core, "_absolute_command", stop)
    with pytest.raises(SystemExit):
        core.run(object())
    assert order == ["claim", "next"]


def test_start_window_host_at_launch_starts_regardless_of_the_preference(
        tmp_path, monkeypatch):
    """The host is started whenever the platform can run one at all — the
    `native_windows_enabled` preference never gates the launch-time start; it
    only decides the host's initial `enabled` state (the host reads it from
    prefs.json itself once listening) and is toggled live afterwards."""
    import json

    class _P:
        state = tmp_path
        logs = tmp_path

        def log(self, message):
            pass

    (tmp_path / "prefs.json").write_text(json.dumps({"native_windows_enabled": False}))
    monkeypatch.setattr(core._backend, "windows",
                        types.SimpleNamespace(launchable=lambda: True),
                        raising=False)
    started = []
    monkeypatch.setattr(core, "_start_window_host", lambda *a: started.append(a))
    core._start_window_host_at_launch(_P(), 9000)
    assert len(started) == 1 and started[0][1] == 9000
    assert core._host_paths is not None and core._host_port == 9000


def test_start_window_host_at_launch_skips_when_the_platform_cannot_run_one(
        tmp_path, monkeypatch):
    class _P:
        state = tmp_path
        logs = tmp_path

        def log(self, message):
            pass

    monkeypatch.setattr(core._backend, "windows",
                        types.SimpleNamespace(launchable=lambda: False),
                        raising=False)
    started = []
    monkeypatch.setattr(core, "_start_window_host", lambda *a: started.append(a))
    core._start_window_host_at_launch(_P(), 9000)
    assert started == []
    assert core._host_paths is not None and core._host_port == 9000


def test_resolve_window_host_never_starts_a_host(tmp_path, monkeypatch):
    """`_resolve_window_host` only waits on a start already in flight — the
    only start is the one `run()` kicks off at launch."""
    class _P:
        state = tmp_path
        logs = tmp_path

        def log(self, message):
            pass

    core._host_paths, core._host_port = _P(), 9000
    monkeypatch.setattr(core._backend, "windows",
                        types.SimpleNamespace(launchable=lambda: True),
                        raising=False)
    started = []
    monkeypatch.setattr(core, "_start_window_host", lambda *a: started.append(a))
    assert core._resolve_window_host() is None
    assert started == []


def test_resolve_window_host_waits_for_the_launch_time_start(monkeypatch):
    class _P:
        logs = None

        def log(self, message):
            pass

    core._host_paths, core._host_port = _P(), 9000
    core._host_starting = True
    core._host_attempt_done.clear()

    def finish():
        core._window_host = _FakeHost(True)
        core._host_starting = False
        core._host_attempt_done.set()

    threading.Timer(0.05, finish).start()
    result = core._resolve_window_host()
    assert result is not None and result.shows is True


def test_resolve_window_host_falls_back_without_waiting_forever(monkeypatch):
    """A host that never finishes starting (bounded by `_HOST_WAIT_S`) must
    not hang `_open_browser` — the caller falls back to a browser tab for
    this one open."""
    class _P:
        logs = None

        def log(self, message):
            pass

    core._host_paths, core._host_port = _P(), 9000
    monkeypatch.setattr(core, "_HOST_WAIT_S", 0.05)
    core._host_starting = True
    core._host_attempt_done.clear()  # never set again within the test
    assert core._resolve_window_host() is None


def test_start_window_host_does_nothing_once_stopping(monkeypatch):
    paths = _Paths()
    constructed = []
    monkeypatch.setattr(
        core._backend, "windows",
        types.SimpleNamespace(WindowHost=lambda *a: constructed.append(a)),
        raising=False)
    core._host_stopping = True
    core._start_window_host(paths, 9000)
    assert constructed == [] and core._host_starting is False


def test_stop_window_host_waits_for_an_in_flight_start_and_never_orphans_it(
        monkeypatch):
    """A host that finishes starting while `_stop_window_host` is already
    tearing things down must be stopped by the worker itself — publishing it
    into `_window_host` after that point would leave it running with nobody
    left tracking it."""
    paths = _Paths()
    stop_calls = []

    class FakeHost:
        def start(self):
            time.sleep(0.05)
            return True

        def stop(self):
            stop_calls.append(1)

    monkeypatch.setattr(
        core._backend, "windows",
        types.SimpleNamespace(WindowHost=lambda *a: FakeHost()),
        raising=False)

    core._start_window_host(paths, 9000)
    assert core._host_starting is True  # the start is still in flight

    core._stop_window_host()

    assert core._window_host is None  # never published
    assert stop_calls == [1]  # the worker stopped it itself instead


# ---- server start: readiness ceiling and retries (#3034) ---------------------
#
# Driven on a fake clock: each attempt's script advances it, so nothing here
# waits on real time or measures it.

class _Clock:
    def __init__(self):
        self.now = 1000.0

    def monotonic(self):
        return self.now


class _ServerProcess:
    def __init__(self):
        self.dead = False

    def wait(self, timeout_ms):
        return self.dead


def _times_out(clock, process, port, timeout_s, on_poll):
    clock.now += timeout_s
    on_poll()  # alive: no error
    return False


def _dies_after(seconds):
    def run(clock, process, port, timeout_s, on_poll):
        clock.now += seconds
        process.dead = True
        on_poll()  # raises: the child exited
        raise AssertionError("a dead child must fail the wait")
    return run


def _ready_after(listening_s, ready_s):
    def run(clock, process, port, timeout_s, on_poll):
        assert ready_s <= timeout_s
        clock.now += listening_s
        port["open"] = True
        on_poll()
        clock.now += ready_s - listening_s
        on_poll()
        return True
    return run


def _ready_unseen(ready_s):
    """Ready on the first probe, before any poll saw the port open."""
    def run(clock, process, port, timeout_s, on_poll):
        on_poll()
        clock.now += ready_s
        port["open"] = True
        return True
    return run


def _start(monkeypatch, attempts, ceiling=None):
    """Run `_start_ready_server` with one script per attempt. `ceiling` is the
    backend's READY_TIMEOUT_S hook (None: the backend has none)."""
    if ceiling is None:
        monkeypatch.delattr(core._backend, "READY_TIMEOUT_S", raising=False)
    else:
        monkeypatch.setattr(core._backend, "READY_TIMEOUT_S", ceiling, raising=False)
    clock = _Clock()
    monkeypatch.setattr(core, "time", types.SimpleNamespace(
        monotonic=clock.monotonic, sleep=time.sleep, time=time.time))
    jobs, processes, waits = [], [], []
    port = {"open": False}

    class FakeJob:
        def __init__(self):
            self.closed = False
            jobs.append(self)

        def close(self):
            self.closed = True

    def start_server(job, paths, port_number, token):
        port["open"] = False
        processes.append(_ServerProcess())
        return processes[-1]

    script = iter(attempts)

    def wait_until_ready(port_number, token, timeout_s, *, instance_id, on_poll):
        waits.append(timeout_s)
        return next(script)(clock, processes[-1], port, timeout_s, on_poll)

    monkeypatch.setattr(core, "Job", FakeJob)
    monkeypatch.setattr(core, "_available_port", lambda: 9000)
    monkeypatch.setattr(core, "_start_server", start_server)
    monkeypatch.setattr(core, "_port_in_use", lambda port_number: port["open"])
    monkeypatch.setattr(core.desktop_probe, "wait_until_ready", wait_until_ready)
    paths = _Paths()
    result = error = None
    try:
        result = core._start_ready_server(paths, "token")
    except Exception as raised:  # noqa: BLE001 - returned for the test to assert on
        error = raised
    return types.SimpleNamespace(result=result, error=error, jobs=jobs,
                                 waits=waits, log=paths.messages)


def test_a_slow_cold_start_is_waited_for_not_killed(monkeypatch):
    # The reporter's machine needed ~14 s before the server's first log line
    # and was killed at 20 s, a second short of ready (#3034).
    run = _start(monkeypatch, [_ready_after(40.0, 60.0)], ceiling=90.0)

    assert run.error is None and run.result[2] == 9000
    assert run.waits == [90.0]
    assert not run.jobs[0].closed
    assert run.log == ["server ready in 60.0s (attempt 1, port open after 40.0s)"]


def test_a_live_server_at_the_long_ceiling_is_not_restarted(monkeypatch):
    # Starting over only repeats the slow import; one 90 s wait is the limit.
    run = _start(monkeypatch, [_times_out, _times_out, _times_out], ceiling=90.0)

    assert isinstance(run.error, TimeoutError)
    assert run.waits == [90.0]
    assert len(run.jobs) == 1 and run.jobs[0].closed
    assert run.log == ["start attempt 1 failed after 90.0s (port never opened): "
                       "Python server did not become ready"]


def test_a_dead_server_fails_fast_and_retries_with_the_time_left(monkeypatch):
    run = _start(monkeypatch, [_dies_after(5.0), _ready_after(2.0, 3.0)], ceiling=90.0)

    assert run.error is None
    assert run.waits == [90.0, 85.0]
    assert [job.closed for job in run.jobs] == [True, False]
    assert run.log[0] == ("start attempt 1 failed after 5.0s (port never opened): "
                          "Python server failed during startup")
    assert run.log[1] == "server ready in 3.0s (attempt 2, port open after 2.0s)"


def test_without_the_hook_each_of_three_attempts_waits_twenty_seconds(monkeypatch):
    # Linux keeps its old behaviour: three 20 s attempts, a timeout retried.
    run = _start(monkeypatch, [_times_out, _times_out, _times_out])

    assert isinstance(run.error, TimeoutError)
    assert run.waits == [20.0, 20.0, 20.0]
    assert all(job.closed for job in run.jobs) and len(run.jobs) == 3


def test_a_port_that_opened_between_polls_reads_open_at_ready(monkeypatch):
    run = _start(monkeypatch, [_ready_unseen(4.0)])

    assert run.log == ["server ready in 4.0s (attempt 1, port open after 4.0s)"]


@pytest.mark.skipif(sys.platform != "win32", reason="the Windows backend's own hook")
def test_the_windows_backend_waits_ninety_seconds_once():
    assert core._ready_budget() == (90.0, 90.0)


@pytest.mark.parametrize("ceiling, timeout", [(None, 75.0), (90.0, 105.0)])
def test_a_second_launch_waits_out_the_whole_start_budget(monkeypatch, ceiling, timeout):
    # The primary answers its pipe only after its server is ready, so a
    # second launch during a slow first start must not give up first.
    if ceiling is None:
        monkeypatch.delattr(core._backend, "READY_TIMEOUT_S", raising=False)
    else:
        monkeypatch.setattr(core._backend, "READY_TIMEOUT_S", ceiling, raising=False)
    sent = []

    class Secondary(core.instance.SecondaryInstance):
        def __init__(self):
            pass

        def send(self, command, timeout):
            sent.append(timeout)

    monkeypatch.setattr(core, "_claim_activation_token", lambda: None)
    monkeypatch.setattr(core.instance.InstanceNames, "current_user", lambda: None)
    monkeypatch.setattr(core.instance, "acquire", lambda names: Secondary())
    core.run(protocol.OpenHome())

    assert sent == [timeout]
