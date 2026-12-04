"""D1482: a daemon-only app's unbuilt venv is built by start/restart/autostart
and the daemon is moved onto it once it exists."""
import os
import sys
import threading
import time

import pytest
from fastapi.testclient import TestClient

from fused_render import background_apps, engine, envinstall
from fused_render.server import create_app, engine_host
from fused_render.shell.storage import home_dir

HDRS = {"X-Fused": "1"}


@pytest.fixture()
def workspace(tmp_path, monkeypatch):
    fdir = tmp_path / "Fused"
    fdir.mkdir()
    monkeypatch.setenv("FUSED_RENDER_DIR", str(fdir))
    return fdir


@pytest.fixture()
def client(tmp_path, workspace):
    return TestClient(create_app(start_dir=str(tmp_path)))


@pytest.fixture(autouse=True)
def fast_watcher(monkeypatch):
    monkeypatch.setattr(background_apps, "_ENV_POLL_S", 0.01)
    monkeypatch.setattr(background_apps, "_ENV_MAX_WAIT_S", 5.0)
    background_apps._env_watchers.clear()
    _join_env_threads()
    yield
    # Drain any watcher a test left polling while the fakes are still in
    # place, so none outlives the test and fires into the next one's fakes.
    monkeypatch.setattr(envinstall, "progress",
                        lambda k: {"done": True, "error": "test teardown"})
    end = time.monotonic() + 3
    while background_apps._env_watchers and time.monotonic() < end:
        time.sleep(0.01)
    background_apps._env_watchers.clear()
    _join_env_threads()


def _join_env_threads():
    """_watch_env pops its registry entry while the thread is still alive, so
    wait on the threads themselves: no watcher may outlive its test."""
    for t in list(threading.enumerate()):
        if t.name.startswith("bg-env-") and t is not threading.current_thread():
            t.join(timeout=5)


def _folder(tmp_path, name="app"):
    folder = tmp_path / name
    folder.mkdir()
    (folder / "pyproject.toml").write_text(
        '[tool.fused-render.app]\ndaemon = "daemon.py"\n')
    (folder / "daemon.py").write_text("# daemon\n")
    (folder / "index.html").write_text("<html></html>")
    return folder


def _venv_python(tmp_path):
    """A python path under the home venv store (passes `_validate_interpreter`),
    not created yet."""
    return os.path.join(home_dir(), "venvs", tmp_path.name, "bin", "python")


def _child(engine_id, python, folder, version="v1"):
    return engine_host.Child(engine_id=engine_id, python=python,
                             daemon=str(folder / "daemon.py"), cache="c",
                             version=version, pid=1)


def _wait(pred, timeout=3.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(0.01)
    return False


class FakeEnv:
    """Stands in for envinstall.start/is_installed/progress/venv_key_for."""

    def __init__(self, monkeypatch, venv_python):
        self.venv_python = venv_python
        self.installed = False
        self.error = None
        self.starts = []
        monkeypatch.setattr(envinstall, "start", self.start)
        monkeypatch.setattr(envinstall, "is_installed", lambda p: self.installed)
        monkeypatch.setattr(envinstall, "progress", self.progress)
        monkeypatch.setattr(envinstall, "venv_key_for", lambda p: "key")
        monkeypatch.setattr(background_apps, "interpreter_for",
                            lambda f: self.venv_python)

    def start(self, project_dir, **kw):
        self.starts.append(project_dir)
        return {"key": "key", "stage": "spawn", "pct": 1, "done": False, "error": None}

    def progress(self, key):
        if self.error:
            return {"done": True, "error": self.error}
        return {"done": False, "error": None}

    def finish(self, script="", installed=True):
        os.makedirs(os.path.dirname(self.venv_python), exist_ok=True)
        with open(self.venv_python, "w", encoding="utf-8") as fh:
            fh.write(script)
        os.chmod(self.venv_python, 0o755)
        self.installed = installed


# ---------------------------------------------------------- engine_host.restart


def test_restart_with_python_swaps_the_interpreter(monkeypatch, tmp_path):
    folder = _folder(tmp_path)
    old = _child("bg_swap", sys.executable, folder)
    monkeypatch.setitem(engine_host._children, "bg_swap", old)
    spawned = []
    monkeypatch.setattr(engine_host, "_terminate", lambda c: None)
    monkeypatch.setattr(engine_host, "_spawn", lambda c: spawned.append(c))
    monkeypatch.setattr(engine_host, "_replay", lambda c: None)
    venv_py = _venv_python(tmp_path)

    child = engine_host.restart("bg_swap", version="v2", python=venv_py)
    assert child.python == venv_py and child.version == "v2"
    assert spawned == [child]

    # default keeps the existing interpreter
    child2 = engine_host.restart("bg_swap")
    assert child2.python == venv_py


def test_restart_refuses_a_foreign_python(monkeypatch, tmp_path):
    folder = _folder(tmp_path)
    monkeypatch.setitem(engine_host._children, "bg_bad",
                        _child("bg_bad", sys.executable, folder))
    monkeypatch.setattr(engine_host, "_terminate",
                        lambda c: pytest.fail("must validate before killing"))
    with pytest.raises(engine_host.EngineError):
        engine_host.restart("bg_bad", python="/usr/bin/evil")


# ------------------------------------------------------------------ routes


def test_restart_route_passes_the_fresh_interpreter(client, tmp_path, monkeypatch):
    folder = _folder(tmp_path)
    engine_id = background_apps.engine_id_for(str(folder))
    monkeypatch.setattr(background_apps, "interpreter_for", lambda f: sys.executable)
    live = _child(engine_id, sys.executable, folder)
    monkeypatch.setattr(engine_host, "current", lambda eid: live)
    got = {}

    def fake_restart(eid, failed=None, version=None, *, python=None):
        got["python"] = python
        return _child(eid, python or sys.executable, folder, version or "v")

    monkeypatch.setattr(engine_host, "restart", fake_restart)
    resp = client.post("/api/apps/background/restart",
                       json={"html": str(folder / "index.html")}, headers=HDRS)
    assert resp.status_code == 200, resp.text
    assert got["python"] == sys.executable
    assert "installing" not in resp.json()


def test_start_with_unbuilt_venv_builds_once_and_reports_installing(
        client, tmp_path, monkeypatch):
    folder = _folder(tmp_path)
    env = FakeEnv(monkeypatch, _venv_python(tmp_path))
    monkeypatch.setattr(engine_host, "ensure_background",
                        lambda eid, py, *a, **k: _child(eid, py, folder))
    monkeypatch.setattr(engine_host, "current", lambda eid: None)

    resp = client.post("/api/apps/background/start",
                       json={"html": str(folder / "index.html")}, headers=HDRS)
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["installing"] is True
    assert body["install"]["stage"] == "spawn"
    assert env.starts == [os.path.realpath(str(folder))]
    env.error = "boom"  # let the watcher finish


def test_start_with_built_venv_does_not_touch_envinstall(
        client, tmp_path, monkeypatch):
    folder = _folder(tmp_path)
    monkeypatch.setattr(background_apps, "interpreter_for", lambda f: sys.executable)
    monkeypatch.setattr(envinstall, "start",
                        lambda *a, **k: pytest.fail("nothing to build"))
    monkeypatch.setattr(engine_host, "ensure_background",
                        lambda eid, py, *a, **k: _child(eid, py, folder))
    resp = client.post("/api/apps/background/start",
                       json={"html": str(folder / "index.html")}, headers=HDRS)
    assert resp.status_code == 200
    assert "installing" not in resp.json()


# ------------------------------------------------------------------ watcher


def test_watcher_respawns_on_venv_after_install(tmp_path, monkeypatch):
    folder = _folder(tmp_path)
    f = os.path.realpath(str(folder))
    eid = background_apps.engine_id_for(f)
    env = FakeEnv(monkeypatch, _venv_python(tmp_path))
    live = _child(eid, sys.executable, folder)
    monkeypatch.setattr(engine_host, "current", lambda e: live)
    monkeypatch.setattr(engine_host, "_alive", lambda c: True)
    calls = []
    monkeypatch.setattr(engine_host, "restart",
                        lambda e, failed=None, version=None, *, python=None:
                        calls.append((e, version, python)))

    assert background_apps.build_env_then_respawn(f)["stage"] == "spawn"
    time.sleep(0.05)
    assert calls == []  # not installed yet
    env.finish()
    assert _wait(lambda: calls)
    assert calls == [(eid, background_apps.version_for(f, env.venv_python),
                      env.venv_python)]
    assert _wait(lambda: f not in background_apps._env_watchers)


def test_watcher_does_nothing_when_no_child_is_running(tmp_path, monkeypatch):
    folder = _folder(tmp_path)
    f = os.path.realpath(str(folder))
    env = FakeEnv(monkeypatch, _venv_python(tmp_path))
    monkeypatch.setattr(engine_host, "current", lambda e: None)
    monkeypatch.setattr(engine_host, "restart",
                        lambda *a, **k: pytest.fail("nothing to restart"))
    monkeypatch.setattr(engine_host, "ensure_background",
                        lambda *a, **k: pytest.fail("not start_if_stopped"))
    background_apps.build_env_then_respawn(f)
    env.finish()
    assert _wait(lambda: f not in background_apps._env_watchers)


def test_watcher_leaves_the_fallback_alone_on_install_error(
        tmp_path, monkeypatch, caplog):
    folder = _folder(tmp_path)
    f = os.path.realpath(str(folder))
    env = FakeEnv(monkeypatch, _venv_python(tmp_path))
    env.error = "no wheel for pypdf"
    monkeypatch.setattr(engine_host, "current",
                        lambda e: pytest.fail("must not look at the engine"))
    with caplog.at_level("WARNING"):
        background_apps.build_env_then_respawn(f)
        assert _wait(lambda: f not in background_apps._env_watchers)
    assert "no wheel for pypdf" in caplog.text


def test_two_starts_share_one_watcher(tmp_path, monkeypatch):
    folder = _folder(tmp_path)
    f = os.path.realpath(str(folder))
    env = FakeEnv(monkeypatch, _venv_python(tmp_path))
    monkeypatch.setattr(engine_host, "current", lambda e: None)
    def watchers():
        return {t for t in threading.enumerate()
                if t.name.startswith("bg-env-")}

    before = watchers()
    background_apps.build_env_then_respawn(f)
    background_apps.build_env_then_respawn(f)
    assert len(watchers() - before) == 1
    assert len(env.starts) == 2  # envinstall.start itself is idempotent
    env.error = "stop"
    assert _wait(lambda: f not in background_apps._env_watchers)


def test_helper_never_raises(tmp_path, monkeypatch):
    folder = _folder(tmp_path)
    FakeEnv(monkeypatch, _venv_python(tmp_path))

    def boom(*a, **k):
        raise RuntimeError("uv missing")

    monkeypatch.setattr(envinstall, "start", boom)
    assert background_apps.build_env_then_respawn(str(folder)) is None


def test_helper_ignores_a_folder_that_runs_on_sys_executable(tmp_path, monkeypatch):
    monkeypatch.setattr(background_apps, "interpreter_for", lambda f: sys.executable)
    monkeypatch.setattr(envinstall, "start",
                        lambda *a, **k: pytest.fail("nothing to build"))
    assert background_apps.build_env_then_respawn(str(tmp_path)) is None


# -------------------------------------------------------------- autostart


def test_resurrect_autostart_builds_then_starts(tmp_path, workspace, monkeypatch):
    folder = _folder(tmp_path)
    f = os.path.realpath(str(folder))
    background_apps.set_autostart(f, True)
    env = FakeEnv(monkeypatch, _venv_python(tmp_path))
    started = []
    monkeypatch.setattr(engine_host, "current", lambda e: None)
    monkeypatch.setattr(engine_host, "ensure_background",
                        lambda eid, py, *a, **k: started.append(py))

    background_apps.resurrect_autostart()
    assert env.starts == [f]
    assert started == []  # skipped until the venv lands
    env.finish()
    assert _wait(lambda: started)
    assert started == [env.venv_python]


# ------------------------------------------- failed fallback still builds (D1482)


def _failing_spawn(*a, **k):
    raise engine_host.EngineError("no module named pypdf")


@pytest.mark.parametrize("route", ["start", "restart"])
def test_failed_fallback_spawn_still_starts_build_and_reports_installing(
        client, tmp_path, monkeypatch, route):
    folder = _folder(tmp_path)
    f = os.path.realpath(str(folder))
    env = FakeEnv(monkeypatch, _venv_python(tmp_path))
    monkeypatch.setattr(engine_host, "ensure_background", _failing_spawn)
    monkeypatch.setattr(engine_host, "current", lambda eid: None)
    flags = []
    real = background_apps.build_env_then_respawn
    monkeypatch.setattr(
        background_apps, "build_env_then_respawn",
        lambda folder, start_if_stopped=False:
        (flags.append(start_if_stopped), real(folder, start_if_stopped))[1])

    resp = client.post(f"/api/apps/background/{route}",
                       json={"html": str(folder / "index.html")}, headers=HDRS)
    assert resp.status_code == 502, resp.text
    body = resp.json()
    assert "being installed" in body["error"]
    assert body["installing"] is True
    assert body["install"]["stage"] == "spawn"
    assert env.starts == [f]
    assert flags == [True]
    env.error = "stop"


def test_later_start_if_stopped_call_upgrades_an_existing_watcher(
        tmp_path, monkeypatch):
    folder = _folder(tmp_path)
    f = os.path.realpath(str(folder))
    eid = background_apps.engine_id_for(f)
    env = FakeEnv(monkeypatch, _venv_python(tmp_path))
    monkeypatch.setattr(engine_host, "current", lambda e: None)
    started = []
    monkeypatch.setattr(engine_host, "ensure_background",
                        lambda *a, **k: started.append(a[0]))

    background_apps.build_env_then_respawn(f)  # False watcher
    background_apps.build_env_then_respawn(f, start_if_stopped=True)
    background_apps.build_env_then_respawn(f)  # must not downgrade
    env.finish()
    assert _wait(lambda: started)
    assert started == [eid]
    assert _wait(lambda: f not in background_apps._env_watchers)


# ------------------------------------------- review round: race / shutdown / stop


def test_call_after_watcher_decided_starts_a_fresh_watcher(tmp_path, monkeypatch):
    folder = _folder(tmp_path)
    f = os.path.realpath(str(folder))
    eid = background_apps.engine_id_for(f)
    env = FakeEnv(monkeypatch, _venv_python(tmp_path))
    monkeypatch.setattr(engine_host, "current", lambda e: None)
    entered, release = threading.Event(), threading.Event()
    moves = []
    real_move = background_apps._move_onto_venv

    def slow_move(folder_, flag, *a):
        moves.append(flag)
        entered.set()
        release.wait(5)
        return real_move(folder_, flag, *a)

    monkeypatch.setattr(background_apps, "_move_onto_venv", slow_move)
    started = []
    monkeypatch.setattr(engine_host, "ensure_background",
                        lambda *a, **k: started.append(a[0]))
    # is_installed is already true, so the first call's watcher decides at once.
    monkeypatch.setattr(envinstall, "is_installed", lambda p: True)
    background_apps.build_env_then_respawn(f)
    assert entered.wait(5)
    # The watcher already decided (flag False). The registry entry must be gone,
    # so this call is not OR-ed into a decided watcher.
    assert f not in background_apps._env_watchers
    background_apps.build_env_then_respawn(f, start_if_stopped=True)
    env.finish()
    release.set()
    assert _wait(lambda: started == [eid])
    assert moves == [False, True]


def test_old_watcher_finally_does_not_pop_a_newer_entry(tmp_path, monkeypatch):
    folder = _folder(tmp_path)
    f = os.path.realpath(str(folder))
    FakeEnv(monkeypatch, _venv_python(tmp_path)).error = "x"
    other = threading.Thread(target=lambda: None)
    background_apps._env_watchers[f] = [True, other]
    background_apps._watch_env(f)
    assert background_apps._env_watchers[f] == [True, other]
    background_apps._env_watchers.clear()


def test_watcher_does_not_spawn_after_shutdown(tmp_path, monkeypatch):
    folder = _folder(tmp_path)
    f = os.path.realpath(str(folder))
    env = FakeEnv(monkeypatch, _venv_python(tmp_path))
    stopping = threading.Event()
    stopping.set()
    monkeypatch.setattr(engine_host, "_stopping", stopping)
    monkeypatch.setattr(engine_host, "current", lambda e: None)
    monkeypatch.setattr(engine_host, "ensure_background",
                        lambda *a, **k: pytest.fail("quitting"))
    env.finish()
    background_apps._move_onto_venv(f, True)
    background_apps.build_env_then_respawn(f, start_if_stopped=True)
    assert _wait(lambda: f not in background_apps._env_watchers)


def test_shutdown_event_stops_the_watcher(tmp_path, monkeypatch):
    folder = _folder(tmp_path)
    f = os.path.realpath(str(folder))
    env = FakeEnv(monkeypatch, _venv_python(tmp_path))
    ev = threading.Event()
    ev.set()
    monkeypatch.setattr(engine_host, "current", lambda e: None)
    monkeypatch.setattr(engine_host, "ensure_background",
                        lambda *a, **k: pytest.fail("shutting down"))
    background_apps.build_env_then_respawn(f, start_if_stopped=True,
                                           shutdown_event=ev)
    env.finish()
    assert _wait(lambda: f not in background_apps._env_watchers)


def test_spawn_that_straddles_shutdown_is_stopped(tmp_path, monkeypatch):
    folder = _folder(tmp_path)
    f = os.path.realpath(str(folder))
    eid = background_apps.engine_id_for(f)
    env = FakeEnv(monkeypatch, _venv_python(tmp_path))
    env.finish()
    ev = threading.Event()
    monkeypatch.setattr(engine_host, "current", lambda e: None)
    monkeypatch.setattr(engine_host, "ensure_background",
                        lambda *a, **k: ev.set())
    stopped = []
    monkeypatch.setattr(engine_host, "stop", lambda e: stopped.append(e))
    background_apps._move_onto_venv(f, True, shutdown_event=ev)
    assert stopped == [eid]


def test_stop_during_build_cancels_the_pending_start(tmp_path, monkeypatch):
    folder = _folder(tmp_path)
    f = os.path.realpath(str(folder))
    env = FakeEnv(monkeypatch, _venv_python(tmp_path))
    monkeypatch.setattr(engine_host, "current", lambda e: None)
    monkeypatch.setattr(engine_host, "ensure_background",
                        lambda *a, **k: pytest.fail("stopped by the user"))
    background_apps.build_env_then_respawn(f, start_if_stopped=True)
    background_apps.cancel_pending_start(f)
    env.finish()
    assert _wait(lambda: f not in background_apps._env_watchers)


def test_stop_then_start_during_build_still_starts(tmp_path, monkeypatch):
    folder = _folder(tmp_path)
    f = os.path.realpath(str(folder))
    eid = background_apps.engine_id_for(f)
    env = FakeEnv(monkeypatch, _venv_python(tmp_path))
    monkeypatch.setattr(engine_host, "current", lambda e: None)
    started = []
    monkeypatch.setattr(engine_host, "ensure_background",
                        lambda *a, **k: started.append(a[0]))
    background_apps.build_env_then_respawn(f, start_if_stopped=True)
    background_apps.cancel_pending_start(f)
    background_apps.build_env_then_respawn(f, start_if_stopped=True)
    env.finish()
    assert _wait(lambda: started == [eid])


def test_cancel_pending_start_without_watcher_is_a_noop(tmp_path):
    background_apps.cancel_pending_start(str(tmp_path / "nothing"))


def test_stop_route_cancels_the_pending_start(client, tmp_path, monkeypatch):
    folder = _folder(tmp_path)
    f = os.path.realpath(str(folder))
    cancelled = []
    monkeypatch.setattr(background_apps, "cancel_pending_start",
                        lambda p: cancelled.append(p))
    monkeypatch.setattr(engine_host, "stop", lambda e: None)
    resp = client.post("/api/apps/background/stop",
                       json={"html": str(folder / "index.html")}, headers=HDRS)
    assert resp.status_code == 200, resp.text
    assert cancelled == [f]


def test_validate_interpreter_accepts_the_folders_own_venv(tmp_path, monkeypatch):
    folder = _folder(tmp_path)
    real = tmp_path / "uvpy" / "python3.12"
    real.parent.mkdir()
    real.write_text("")
    vpy = envinstall.venv_python_for(str(folder))
    os.makedirs(os.path.dirname(vpy), exist_ok=True)
    os.symlink(str(real), vpy)
    with pytest.raises(engine_host.EngineError):
        engine_host._validate_interpreter(vpy)
    with pytest.raises(engine_host.EngineError):
        engine_host._validate_interpreter(vpy, folder=str(tmp_path / "other"))
    engine_host._validate_interpreter(vpy, folder=str(folder))


def _main_folder(tmp_path, dep):
    folder = tmp_path / "mainapp"
    folder.mkdir()
    (folder / "pyproject.toml").write_text(
        f'[project]\nname = "mainapp"\nversion = "0"\ndependencies = ["{dep}"]\n\n'
        '[tool.fused-render.app]\nmain = "compute.py"\n')
    (folder / "compute.py").write_text(
        f"import {dep}\n\n\ndef main():\n    return {dep}.VALUE\n")
    (folder / "index.html").write_text("<html></html>")
    return folder


@pytest.mark.skipif(sys.platform == "win32",
                    reason="the stand-in venv interpreter is a shell script")
def test_a_fresh_main_app_waits_for_its_venv_instead_of_failing_on_the_fallback(
        client, tmp_path, monkeypatch):
    folder = _main_folder(tmp_path, "fr_first_run_dep")
    (tmp_path / "pyproject.toml").write_text(
        '[project]\nname = "outer"\nversion = "0"\ndependencies = ["outer_dep"]\n')
    eid = background_apps.engine_id_for(os.path.realpath(str(folder)))
    site = tmp_path / "venv-site"
    site.mkdir()
    (site / "fr_first_run_dep.py").write_text("VALUE = 'from-venv'\n")
    env = FakeEnv(monkeypatch, _venv_python(tmp_path))
    monkeypatch.setattr(envinstall, "script_python_ready", lambda: True)
    call = lambda: client.post(f"/api/engines/{eid}/proxy/call", json={}, headers=HDRS)
    env.finish(f'#!/bin/sh\nexec "{sys.executable}" "$@"\n', installed=False)
    try:
        start = client.post("/api/apps/background/start",
                            json={"html": str(folder / "index.html")}, headers=HDRS)
        assert start.json()["installing"] is True
        assert engine_host.current(eid).python == sys.executable
        with monkeypatch.context() as m:
            m.setattr(background_apps, "hold_for_env", lambda c: 1 / 0)
            assert call().json()["error"]["type"] == "ModuleNotFoundError"

        first = call().json()
        assert first["error"]["type"] == "EnvNotInstalled", first
        need = first["needs_install"]
        assert need["py"] == str(folder / "compute.py")
        install = client.post("/api/env/install", headers=HDRS,
                              json={"py": need["py"], "app": need["app"]})
        assert install.json()["project"] == str(folder) == env.starts[-1]
        stale = client.post("/api/env/install", headers=HDRS,
                            json={"py": need["py"], "app": str(tmp_path)})
        assert stale.json()["project"] == str(tmp_path)

        engine_host._terminate(engine_host.current(eid))
        env.finish(f'#!/bin/sh\nPYTHONPATH="{site}" exec "{sys.executable}" "$@"\n')
        second = call().json()
        assert (second["ok"], second.get("result")) == (True, "from-venv"), second
        assert engine_host.current(eid).python == env.venv_python
    finally:
        env.error = "test done"
        engine_host.stop(eid)


def test_hold_for_env_forwards_holds_or_moves_the_worker_once(tmp_path, monkeypatch):
    folder = _main_folder(tmp_path, "fr_dep")
    f = os.path.realpath(str(folder))
    eid = background_apps.engine_id_for(f)
    env = FakeEnv(monkeypatch, _venv_python(tmp_path))
    fallback = engine_host.Child(
        engine_id=eid, python=sys.executable, daemon=engine_host.DEFAULT_DAEMON,
        cache="c", version="v1", pid=1, module=str(folder / "compute.py"), folder=f)
    monkeypatch.setitem(engine_host._children, eid, fallback)
    monkeypatch.setattr(engine_host, "current", lambda e: fallback)
    monkeypatch.setattr(engine_host, "_alive", lambda c: True)
    monkeypatch.setattr(engine_host, "_ping", lambda c: False)
    for name in ("_terminate", "_replay"):
        monkeypatch.setattr(engine_host, name, lambda c: None)
    spawned = []
    monkeypatch.setattr(engine_host, "_spawn", spawned.append)
    monkeypatch.setattr(engine, "app_satisfies", lambda reqs: True)

    assert background_apps.hold_for_env(fallback) is None
    (folder / "uv.lock").write_text("")
    env.installed = True
    assert background_apps.hold_for_env(fallback)["error"]["type"] == "EnvNotInstalled"
    assert spawned == []

    env.finish()
    background_apps._move_onto_venv(f, start_if_stopped=False)
    assert background_apps.hold_for_env(fallback) is None
    assert [c.python for c in spawned] == [env.venv_python]

    engine_host._children[eid] = engine_host.Child(
        engine_id=eid, python=sys.executable, daemon=engine_host.DEFAULT_DAEMON,
        cache="c", version="v1", pid=2, module=str(folder / "compute.py"), folder=f)
    background_apps._move_onto_venv(f, start_if_stopped=False)
    assert [c.python for c in spawned] == [env.venv_python] * 2
