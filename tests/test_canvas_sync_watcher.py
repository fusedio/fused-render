"""Canvas sync watcher — the two-loops build's workstream A.

The local loop must never wait on the network: a push runs the CLI on a
frozen copy with `_op_lock` released, so an embed snapshot lands while it
runs. Plus the pieces that make the cloud loop visible — the one-writer pid
lock, `sync/state`, the event ring behind `sync/log`, the fs-event disk
signal, and the `sync/events` socket.

Reuses test_canvases.py's harness (stub CLI, manifest/zip shims).
"""
import json
import os
import subprocess
import sys
import threading
import time

import pytest
import rtoml
from fastapi.testclient import TestClient

import fused_render.canvases as canvases_mod
from fused_render import canvas_snapshot, canvas_sync_state
from test_canvas_sync_loops import _rows
from test_canvases import (  # noqa: F401 — fixtures are used by name
    ENV,
    GUARD,
    _BASE_FILES,
    _FakeAgent,
    _cloned_shim_harness,
    _manager,
    _pull_when_stale,
    _reset_module_state,
    _stop_sync,
    _sync_view,
    _wait_for,
    _wait_sync,
    fake_agent,
    harness,
)

EMPTY_SNAPSHOT = {"dashboard_body": {"studioState": {"nodes": []}}, "udfs": []}


def _start(harness):
    res = harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200, res.text
    return _manager()


def _quiet_watcher(monkeypatch):
    """No tick, no debounce, no poll: the test drives the manager's fields."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 30.0)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 30.0)


# -- frozen-copy push ----------------------------------------------------------

def test_a_snapshot_applies_while_a_slow_push_runs(harness, tmp_path, monkeypatch, fake_agent):
    """The CLI push runs on `.sync/push/<name>/` with `_op_lock` free: an embed
    snapshot arriving mid-push is applied at once (not 409'd after
    SNAPSHOT_LOCK_WAIT_S), and the write it makes — not in the frozen copy —
    re-arms the debounce so a second push ships it."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 30.0)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    (harness.clones / "alpha" / ".cache").mkdir()
    (harness.clones / "alpha" / ".cache" / "junk.bin").write_text("x")

    started = threading.Event()
    release = threading.Event()
    seen: dict = {}
    real = canvases_mod._SyncManager._run_push_cli

    def slow_push(self, cli, copy_dir):
        if not started.is_set():
            seen["op_lock_held"] = self._op_lock.locked()
            seen["copy_dir"] = copy_dir
            seen["copy_files"] = sorted(os.listdir(copy_dir))
            seen["copy_a"] = open(os.path.join(copy_dir, "a.py")).read()
            started.set()
            release.wait(5)
        return real(self, cli, copy_dir)

    monkeypatch.setattr(canvases_mod._SyncManager, "_run_push_cli", slow_push)
    manager = _start(harness)
    (harness.clones / "alpha" / "a.py").write_text("a2-edited\n")
    assert started.wait(5), "the push never reached the CLI"
    assert manager.push_state == "pushing"

    t0 = time.time()
    res = harness.client.post(
        "/api/canvases/snapshot",
        json={"env": ENV, "name": "alpha", "gen": 1, "seq": 1, "body": EMPTY_SNAPSHOT}, headers=GUARD)
    elapsed = time.time() - t0
    # A write the copy cannot contain: lands while the CLI is still running.
    (harness.clones / "alpha" / "b.py").write_text("b2-during-push\n")
    time.sleep(0.15)
    release.set()

    assert res.status_code == 200, res.text
    assert res.json()["ok"] is True, res.json()
    assert elapsed < canvases_mod.SNAPSHOT_LOCK_WAIT_S, elapsed
    assert seen["op_lock_held"] is False
    copy_dir = seen["copy_dir"]
    assert copy_dir == os.path.join(str(harness.root), ".sync", "push", "alpha")
    assert seen["copy_a"] == "a2-edited\n"
    assert ".fusedignore" in seen["copy_files"], seen["copy_files"]
    assert ".cache" not in seen["copy_files"], seen["copy_files"]

    # The mid-push write re-armed the debounce: a second push follows.
    status = _wait_sync(lambda s: s["push_seq"] >= 2 and s["push_state"] == "idle")
    assert status["push_seq"] >= 2, status
    pushes = [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "push"]]
    assert pushes and pushes[0][3] == copy_dir and pushes[0][4:] == ["--canvas", "alpha"]
    assert not os.path.exists(copy_dir), "the frozen copy outlived its push"
    actions = [e["action"] for e in harness.client.get(
        "/api/canvases/sync/log?env=unstable&name=alpha").json()["events"]]
    assert "push start" in actions and "push end" in actions and "snapshot applied" in actions


def test_a_pycache_in_the_clone_is_never_synced(harness, tmp_path, monkeypatch):
    """Importing a node's .py locally leaves `__pycache__/` in the clone. It
    is machine state: writing it fires no push, a push never ships it, and
    the sync point never counts it — the server drops the .pyc on import, so
    a base holding it could never match the bundle handed back and every
    poll would read as a remote change, every merge as a local edit."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 30.0)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    clone = harness.clones / "alpha"
    assert "__pycache__/" in (clone / ".fusedignore").read_text().splitlines()

    shipped: list[list[str]] = []
    real = canvases_mod._SyncManager._run_push_cli

    def capture(self, cli, copy_dir):
        shipped.append(sorted(
            os.path.relpath(os.path.join(root, f), copy_dir).replace(os.sep, "/")
            for root, _dirs, files in os.walk(copy_dir) for f in files))
        return real(self, cli, copy_dir)

    monkeypatch.setattr(canvases_mod._SyncManager, "_run_push_cli", capture)
    # Every watcher scan takes one fingerprint: counting them lets the test
    # wait for scans that really ran past the debounce, not a fixed sleep a
    # slow runner could finish before the watcher looked at all.
    scans = [0]
    real_fp = canvases_mod._SyncManager._take_fingerprint

    def counted_fp(self):
        scans[0] += 1
        return real_fp(self)

    monkeypatch.setattr(canvases_mod._SyncManager, "_take_fingerprint", counted_fp)
    manager = _start(harness)

    def settle() -> None:
        """Wait out the debounce, then three more full scans after it: had
        the write counted, the push would be under way by then."""
        until = time.time() + canvases_mod.DEBOUNCE_S
        while time.time() < until:
            time.sleep(0.02)
        start = scans[0]
        deadline = time.time() + 10
        while time.time() < deadline and scans[0] < start + 3:
            time.sleep(0.02)
        assert scans[0] >= start + 3, "the watcher stopped scanning"

    def pycache(rel: str, data: bytes) -> None:
        p = clone / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)

    pycache("__pycache__/a.cpython-312.pyc", b"\x00\xff")
    pycache("sub/__pycache__/b.cpython-312.pyc", b"\x00\xfe")
    settle()
    assert not shipped, "a bytecode cache fired a push"
    assert manager.push_state == "idle"

    (clone / "a.py").write_text("a2-edited\n")
    status = _wait_sync(lambda s: s["push_seq"] >= 1 and s["push_state"] == "idle")
    assert status["push_seq"] >= 1, status
    assert shipped and not any("__pycache__" in f for f in shipped[0]), shipped
    assert "a.py" in shipped[0], shipped
    assert manager._base_files is not None
    assert not any("__pycache__" in rel for rel in manager._base_files), manager._base_files

    # Recompiling (as the next local import does) is still not an edit.
    pycache("__pycache__/a.cpython-312.pyc", b"\x00\xfd")
    settle()
    assert len(shipped) == 1, shipped
    assert manager.push_state == "idle"
    _stop_sync("alpha")


def test_a_sync_point_saved_with_pycache_entries_loads_without_them(
        harness, tmp_path, monkeypatch):
    """A sync point written before the hash walk pruned `__pycache__` lists
    its .pyc files. The walk never will again, so the loaded base must drop
    them — kept, they read as an unpublished deletion on a clean clone. A
    regular FILE that happens to be named `__pycache__` is not a cache dir."""
    _quiet_watcher(monkeypatch)
    shims = _cloned_shim_harness(harness, tmp_path, monkeypatch)
    shims.seed_base("alpha", {**_BASE_FILES, "__pycache__/a.cpython-312.pyc": "x",
                              os.path.join("sub", "__pycache__", "b.pyc"): "y",
                              "__pycache__": "z"}, "t1", revision=1)
    shims.set_manifest("t1", revision=1)
    m = _start(harness)
    assert set(m._base_files) == {*_BASE_FILES, "__pycache__"}, m._base_files


def test_a_pycache_in_the_remote_bundle_is_not_merged(harness, tmp_path, monkeypatch):
    """A bundle member under `__pycache__/` (a push from elsewhere that
    shipped one) is dropped on fetch: written, it would enter the sync point
    while every local hash walk prunes it — a clone dirty after each merge."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    shims.set_remote_files({**_BASE_FILES, "b.py": "b2\n",
                            "__pycache__/a.cpython-312.pyc": "x",
                            "sub/__pycache__/b.pyc": "y"})
    shims.set_manifest("t2", revision=2)
    _poll(m)
    clone = harness.clones / "alpha"
    assert (clone / "b.py").read_text() == "b2\n"
    assert not (clone / "__pycache__").exists() and not (clone / "sub").exists()
    assert not any("__pycache__" in rel for rel in m._base_files), m._base_files
    assert m._dirty_since is None and m.push_state == "idle"


@pytest.mark.parametrize("stdout, in_sync", [
    ("Nothing to do: already up to date (local files match the canvas).\n", True),
    ("would prompt: remove __pycache__/a.cpython-312.pyc\n", True),
    ("remove sub/__pycache__/b.pyc\nwould prompt: remove .cache/x\n", True),
    ("would prompt: remove __pycache__/a.pyc\nupdate remote_udf.py\n", False),
    ("would prompt: remove gone.py\n", False),
    ("would prompt: remove __pycache__\n", False),  # a FILE by that name
    ("create remote_udf.py\n", False),
    ("Would write files (local differs from the canvas).", False),
    ("", False),
    (None, False),
])
def test_a_dry_run_that_only_removes_cache_files_is_in_sync(stdout, in_sync):
    """The external-CLI probe's reading of `pull --dry-run`: the CLI lists
    every local-only file as a delete, so a plan that only removes files
    under a directory the sync never walks is local == remote. Anything
    unrecognised stays a diff (the old, conservative reading)."""
    assert canvases_mod._dry_run_in_sync(stdout) is in_sync


@pytest.mark.parametrize("write_while_waiting, pushes", [(False, 1), (True, 2)])
def test_the_manual_push_waits_its_turn_behind_a_running_push(
        harness, tmp_path, monkeypatch, fake_agent, write_while_waiting, pushes):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    started, release = threading.Event(), threading.Event()
    real = canvases_mod._SyncManager._run_push_cli

    def slow_push(self, cli, copy_dir):
        started.set()
        release.wait(5)
        return real(self, cli, copy_dir)

    monkeypatch.setattr(canvases_mod._SyncManager, "_run_push_cli", slow_push)
    _start(harness)
    (harness.clones / "alpha" / "a.py").write_text("a2\n")
    answers: list = []

    def push():
        answers.append(harness.client.post("/api/canvases/sync/push",
                                           json={"env": ENV, "name": "alpha"}, headers=GUARD))

    first = threading.Thread(target=push)
    first.start()
    assert started.wait(5)
    if write_while_waiting:
        (harness.clones / "alpha" / "b.py").write_text("b2\n")
    second = threading.Thread(target=push)
    monkeypatch.setattr(canvases_mod, "PUSH_TIMEOUT", 0.1)
    second.start()
    second.join(0.3)
    assert second.is_alive(), [a.json() for a in answers]
    monkeypatch.setattr(canvases_mod, "PUSH_TIMEOUT", 180.0)
    release.set()
    first.join(10)
    second.join(10)
    assert [(a.status_code, a.json()["ok"]) for a in answers] == [(200, True), (200, True)], \
        [a.text for a in answers]
    assert len([c for c in harness.calls() if c[:3] == ["workbench", "canvas", "push"]]) == pushes


# -- pid lock ------------------------------------------------------------------

_HOLDER = r"""
import fcntl, json, os, sys, time
path = sys.argv[1]
fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o644)
fcntl.flock(fd, fcntl.LOCK_EX)
os.ftruncate(fd, 0)
os.write(fd, json.dumps({"pid": os.getpid(), "port": 4242, "since": 1.5}).encode())
print("ready", flush=True)
time.sleep(60)
"""


@pytest.mark.skipif(sys.platform == "win32", reason="flock is POSIX")
def test_a_live_foreign_lock_refuses_start_and_a_dead_one_is_taken_over(
        harness, tmp_path, monkeypatch):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    lock = harness.root / ".sync" / "alpha.lock"
    lock.parent.mkdir(parents=True, exist_ok=True)
    other = subprocess.Popen([sys.executable, "-c", _HOLDER, str(lock)],
                             stdout=subprocess.PIPE, text=True)
    try:
        assert other.stdout.readline().strip() == "ready"
        res = harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"},
                                  headers=GUARD)
        assert res.status_code == 409, res.text
        body = res.json()
        assert body["code"] == "owned"
        assert body["owner"] == {"pid": other.pid, "port": 4242, "since": 1.5}
        assert (ENV, "alpha") not in canvases_mod._syncs
        state = harness.client.get("/api/canvases/sync/state?env=unstable&name=alpha").json()
        assert state["watching"] is False and state["watcher_epoch"] is None
        assert state["owner"] == {"pid": other.pid, "port": 4242}
        assert state["other_watchers"] == [{"pid": other.pid, "port": 4242}]
        # A session's push through the intercept learns WHO owns it.
        push = harness.client.post("/api/canvases/sync/push", json={"env": ENV, "name": "alpha"},
                                   headers=GUARD)
        assert push.status_code == 409 and push.json()["code"] == "owned", push.text
        assert push.json()["owner"]["pid"] == other.pid
        # Untouched by the refusal.
        assert json.loads(lock.read_text())["pid"] == other.pid
    finally:
        other.kill()
        other.wait()

    # The holder died: the kernel dropped its flock, the file still names it.
    res = harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200, res.text
    held = json.loads(lock.read_text())
    assert held["pid"] == os.getpid()
    events = harness.client.get("/api/canvases/sync/log?env=unstable&name=alpha").json()["events"]
    taken = [e for e in events if e["action"] == "lock taken over"]
    assert taken and str(other.pid) in taken[0]["detail"], events

    _stop_sync("alpha")
    assert not lock.exists(), "stop() left the writer lock behind"


def test_a_stale_file_naming_a_live_pid_does_not_refuse(harness, tmp_path, monkeypatch):
    """The lock is the flock, not the pid in the file: a file a quit left behind
    whose pid was reused after a reboot (here: our parent, alive) is free."""
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    lock = harness.root / ".sync" / "alpha.lock"
    lock.parent.mkdir(parents=True, exist_ok=True)
    lock.write_text(json.dumps({"pid": os.getppid(), "port": 9, "since": 3.0}))
    res = harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200, res.text
    assert json.loads(lock.read_text())["pid"] == os.getpid()


def test_the_quit_rung_stops_every_manager_and_refuses_new_ones(
        harness, tmp_path, monkeypatch):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    m = _start(harness)
    lock = harness.root / ".sync" / "alpha.lock"
    assert lock.exists()
    monkeypatch.setattr(canvases_mod, "_QUITTING", False)  # restored after the test
    canvases_mod.shutdown()
    assert m.stop_event.is_set() and not m.thread.is_alive() and not m.fs_thread.is_alive()
    assert not lock.exists()
    assert canvases_mod._syncs == {}
    res = harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 409 and res.json()["code"] == "busy", res.text
    assert not lock.exists()

def test_this_processes_own_lock_never_refuses_it(harness, tmp_path, monkeypatch):
    """A manager replaced inside the same server (stop/start, self-heal) finds
    its own pid in the file: re-taken, never 409."""
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    lock = harness.root / ".sync" / "alpha.lock"
    lock.parent.mkdir(parents=True, exist_ok=True)
    lock.write_text(json.dumps({"pid": os.getpid(), "port": 1, "since": 2.0}))
    first = _start(harness)
    # The manager died without stop() — the self-heal path replaces it.
    first.stop_event.set()
    second = _start(harness)
    assert second is not first
    assert json.loads(lock.read_text())["pid"] == os.getpid()
    # The old manager's late stop() must not remove the new one's claim.
    first.stop()
    assert lock.exists()


# -- sync/state ----------------------------------------------------------------

_LEG_KEYS = {
    "embed_to_disk": {"state", "oldest_age_ms", "reason"},
    "disk_to_embed": {"state", "oldest_age_ms", "reason"},
    "disk_to_server": {"state", "oldest_age_ms", "reason", "last_push_at", "push_seq"},
    "server_to_disk": {"state", "since_ms", "changed", "reason"},
}


def _state(harness):
    res = harness.client.get("/api/canvases/sync/state?env=unstable&name=alpha")
    assert res.status_code == 200, res.text
    body = res.json()
    assert {"name", "legs", "disk_rev", "watcher_epoch", "owner", "other_watchers",
            "error_detail"} <= set(body)
    for leg, keys in _LEG_KEYS.items():
        # The contract's keys at least; a state may add its own (`files`,
        # `all_identical` on stale, `owner` on leased).
        assert keys <= set(body["legs"][leg]), (leg, body["legs"][leg])
    return body


def test_state_reports_every_leg_state(harness, tmp_path, monkeypatch):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    m = _start(harness)
    m.push_state = "idle"
    m._dirty_since = None

    s = _state(harness)
    assert {leg: v["state"] for leg, v in s["legs"].items()} == {
        "embed_to_disk": "idle", "disk_to_embed": "idle",
        "disk_to_server": "idle", "server_to_disk": "idle"}
    assert s["owner"]["pid"] == os.getpid()
    assert s["watcher_epoch"] == m.watcher_epoch
    assert s["other_watchers"] == []

    # disk → server
    m._dirty_since = time.time() - 2
    m.push_state = "pending"
    leg = _state(harness)["legs"]["disk_to_server"]
    assert leg["state"] == "pending" and leg["oldest_age_ms"] >= 2000, leg
    m.push_state = "pushing"
    m._push_started_at = time.time() - 1
    leg = _state(harness)["legs"]["disk_to_server"]
    assert leg["state"] == "pushing" and leg["oldest_age_ms"] >= 1000, leg
    m.push_state = "error"
    m.last_error = "fused canvas push failed with 2 error(s)"
    m.error_detail = ["node x has no source file"]
    s = _state(harness)
    assert s["legs"]["disk_to_server"]["state"] == "error"
    assert s["legs"]["disk_to_server"]["reason"] == m.last_error
    assert s["error_detail"] == ["node x has no source file"]
    m.push_state = "pending"
    m.server_stale = {"since": time.time() - 3,
                      "udfs": [{"slug": "a", "kind": "changed"}], "layout": True}
    s = _state(harness)
    assert s["legs"]["disk_to_server"]["state"] == "held"
    assert s["legs"]["disk_to_server"]["reason"] == "server changed: a (changed)"

    # server → disk
    s2d = s["legs"]["server_to_disk"]
    assert s2d["state"] == "stale" and s2d["since_ms"] >= 3000, s2d
    assert s2d["changed"] == [{"slug": "a", "kind": "changed"}, {"slug": None, "kind": "layout"}]
    m._last_pull_error = "could not read the canvas from the server"
    s2d = _state(harness)["legs"]["server_to_disk"]
    assert s2d["state"] == "error" and s2d["reason"] == m._last_pull_error, s2d
    m._pull_in_flight = True
    m._pull_started_at = time.time() - 0.5
    s2d = _state(harness)["legs"]["server_to_disk"]
    assert s2d["state"] == "pulling" and s2d["since_ms"] >= 500, s2d
    m._pull_in_flight = False

    # disk → embed: nothing owed until a frame has spoken to this manager.
    m._frame_seen = True
    m._note_disk()
    m._view_rev = m.disk_rev - 1
    m._rev_times[m.disk_rev] = time.time() - 0.4
    d2e = _state(harness)["legs"]["disk_to_embed"]
    assert d2e["state"] == "pending" and d2e["oldest_age_ms"] >= 400, d2e
    m._last_cut_held = "canvas.toml unreadable: bad"
    d2e = _state(harness)["legs"]["disk_to_embed"]
    assert d2e["state"] == "held" and d2e["reason"] == "canvas.toml unreadable: bad", d2e
    m._delta_error = "the workbench refused the delta for rev 3"
    assert _state(harness)["legs"]["disk_to_embed"]["state"] == "error"
    m._delta_error = None
    m._last_cut_held = None
    m._view_rev = m.disk_rev
    assert _state(harness)["legs"]["disk_to_embed"]["state"] == "idle"

    # The page fills this leg; the server never does.
    assert _state(harness)["legs"]["embed_to_disk"] == {
        "state": "idle", "oldest_age_ms": None, "reason": None}


def test_state_and_log_answer_for_an_unwatched_canvas(harness):
    s = harness.client.get("/api/canvases/sync/state?env=unstable&name=beta").json()
    assert s["watching"] is False and s["disk_rev"] == 0 and s["owner"] is None
    assert all(v["state"] == "idle" for v in s["legs"].values())
    assert harness.client.get("/api/canvases/sync/log?env=unstable&name=beta").json() == {
        "events": [], "next": 0}
    assert harness.client.get("/api/canvases/sync/state?env=unstable&name=../x").status_code == 400


def test_a_delta_cut_and_ack_show_on_the_disk_to_embed_leg(harness, tmp_path, monkeypatch):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    m = _start(harness)
    cut = harness.client.get("/api/canvases/delta?env=unstable&name=alpha&full=1").json()
    assert "ops" in cut, cut
    # A cut is no evidence of a frame (the page cuts and drops with none).
    assert m._frame_seen is False
    assert _state(harness)["legs"]["disk_to_embed"]["state"] == "idle"
    ack = harness.client.post("/api/canvases/delta/ack",
                              json={"env": ENV, "name": "alpha", "rev": cut["rev"]}, headers=GUARD)
    assert ack.status_code == 200 and ack.json()["ok"], ack.text
    assert m._frame_seen is True and m._view_rev == cut["rev"]
    assert _state(harness)["legs"]["disk_to_embed"]["state"] == "idle"
    # Disk moves, the frame has not acked it: pending.
    (harness.clones / "alpha" / "a.py").write_text("a-moved\n")
    m._note_disk()
    assert _state(harness)["legs"]["disk_to_embed"]["state"] == "pending"
    actions = [e["action"] for e in harness.client.get(
        "/api/canvases/sync/log?env=unstable&name=alpha").json()["events"]]
    assert "delta cut" in actions and "delta acked" in actions, actions


# -- sync/log ------------------------------------------------------------------

def test_the_log_ring_keeps_200_and_pages_by_seq(harness, tmp_path, monkeypatch, caplog):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    m = _start(harness)
    caplog.set_level("INFO", logger="fused_render.canvases")
    for i in range(250):
        m.log_event("watcher", "tick", ms=i, detail=f"n{i}")
    assert "canvas unstable/alpha: watcher tick n249 (249 ms)" in caplog.text

    page = harness.client.get("/api/canvases/sync/log?env=unstable&name=alpha&after=0").json()
    events = page["events"]
    assert len(events) == 200
    last = m._log.last_seq
    assert events[-1]["seq"] == last and events[0]["seq"] == last - 199
    assert page["next"] == last
    assert set(events[-1]) == {"seq", "t", "leg", "action", "ms", "ok", "detail"}
    assert events[-1]["detail"] == "n249" and events[-1]["ms"] == 249

    page2 = harness.client.get(f"/api/canvases/sync/log?env=unstable&name=alpha&after={last - 3}").json()
    assert [e["detail"] for e in page2["events"]] == ["n247", "n248", "n249"]
    empty = harness.client.get(f"/api/canvases/sync/log?env=unstable&name=alpha&after={last}").json()
    assert empty == {"events": [], "next": last}
    # An `after` from a previous watcher (beyond this ring) reads as 0.
    reset = harness.client.get(f"/api/canvases/sync/log?env=unstable&name=alpha&after={last + 500}").json()
    assert len(reset["events"]) == 200


# -- fs events -----------------------------------------------------------------

def test_a_file_write_advances_disk_rev_without_the_scan_tick(harness, tmp_path, monkeypatch):
    pytest.importorskip("watchfiles")
    _quiet_watcher(monkeypatch)  # the 1 s scan cannot be what moved the rev
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    m = _start(harness)
    clone = harness.clones / "alpha"
    # FSEvents needs a moment to arm: prime until the watcher demonstrably sees.
    primed = False
    for i in range(30):
        before = m.disk_rev
        (clone / "prime.md").write_text(f"p{i}\n")
        if _wait_for(lambda: m.disk_rev > before, timeout=0.3):
            primed = True
            break
    assert primed, "the fs watcher never reported a write"
    time.sleep(0.2)
    before = m.disk_rev
    (clone / "a.py").write_text("a-fs-event\n")
    assert _wait_for(lambda: m.disk_rev > before, timeout=1.0), \
        "a write did not advance disk_rev within 1 s"
    # Dot-dirs are not the clone's content.
    before = m.disk_rev
    (clone / ".hidden").mkdir(exist_ok=True)
    (clone / ".hidden" / "x.py").write_text("x\n")
    time.sleep(0.5)
    assert m.disk_rev == before


# -- sync/events socket --------------------------------------------------------

def _ws_client(harness):
    return TestClient(harness.client.app, base_url="http://127.0.0.1:1777")


def test_the_events_socket_streams_state_and_log(harness, tmp_path, monkeypatch):
    _quiet_watcher(monkeypatch)
    monkeypatch.setattr(canvases_mod, "SYNC_EVENTS_PING_S", 0.3)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    m = _start(harness)
    client = _ws_client(harness)
    with client.websocket_connect("ws://127.0.0.1:1777/api/canvases/sync/events?env=unstable&name=alpha",
                                  headers={"origin": "http://127.0.0.1:1777"}) as ws:
        first = ws.receive_json()
        assert first["type"] == "state"
        assert first["state"]["name"] == "alpha"
        assert first["state"]["watcher_epoch"] == m.watcher_epoch
        m.log_event("watcher", "hello socket", detail="from the test")
        got_log = got_ping = False
        state_after = None
        for _ in range(40):
            msg = ws.receive_json()
            if msg["type"] == "log" and msg["event"]["action"] == "hello socket":
                got_log = True
            elif msg["type"] == "state" and got_log is False:
                state_after = msg
            elif msg["type"] == "ping":
                got_ping = True
            if got_log and got_ping:
                break
        assert got_log, "the log event never reached the socket"
        assert got_ping, "no heartbeat"
        assert state_after is not None
        # A push-state change wakes it with a fresh state.
        m.push_state = "pending"
        m._dirty_since = time.time()
        for _ in range(40):
            msg = ws.receive_json()
            if msg["type"] == "state" and \
                    msg["state"]["legs"]["disk_to_server"]["state"] == "pending":
                break
        else:
            pytest.fail("the pending push never reached the socket")


def test_the_events_socket_refuses_a_foreign_origin(harness, tmp_path, monkeypatch):
    from starlette.websockets import WebSocketDisconnect

    client = _ws_client(harness)
    with pytest.raises(WebSocketDisconnect) as exc:
        with client.websocket_connect("ws://127.0.0.1:1777/api/canvases/sync/events?env=unstable&name=alpha",
                                      headers={"origin": "https://evil.example"}) as ws:
            ws.receive_json()
    assert exc.value.code == 1008


# Not "staging": #2500 made that a real env, and this case went red on main.
@pytest.mark.parametrize("query", ["name=alpha", "name=alpha&env=nosuchenv"])
def test_the_events_socket_refuses_a_missing_or_unknown_env(harness, query):
    """A canvas is (env, name): no env, no channel. The socket has no body for
    the 400's reason, so it closes 1008 (sync/state carries the reason)."""
    from starlette.websockets import WebSocketDisconnect

    client = _ws_client(harness)
    with pytest.raises(WebSocketDisconnect) as exc:
        with client.websocket_connect(f"ws://127.0.0.1:1777/api/canvases/sync/events?{query}",
                                      headers={"origin": "http://127.0.0.1:1777"}) as ws:
            ws.receive_json()
    assert exc.value.code == 1008


# -- review round: push path invariants -----------------------------------------

def _capture_push(monkeypatch, seen: dict):
    real = canvases_mod._SyncManager._run_push_cli

    def capture(self, cli, copy_dir):
        seen.setdefault("tomls", []).append(open(os.path.join(copy_dir, "canvas.toml")).read())
        seen.setdefault("files", []).append(sorted(os.listdir(copy_dir)))
        sub = os.path.join(copy_dir, "sub")
        if os.path.isdir(sub):
            seen.setdefault("sub", []).append(sorted(os.listdir(sub)))
        return real(self, cli, copy_dir)

    monkeypatch.setattr(canvases_mod._SyncManager, "_run_push_cli", capture)


def test_a_push_reconciles_the_clone_rows_with_its_files(
        harness, tmp_path, monkeypatch, fake_agent):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    seen: dict = {}
    _capture_push(monkeypatch, seen)
    clone = harness.clones / "alpha"
    (clone / "canvas.toml").write_text('[[canvas.nodes]]\nudfName = "ghost"\n[[canvas.nodes]]\nudfName = "b"\n')
    (clone / "b.py").unlink()
    m = _start(harness)
    assert "ghost" in _toml(harness) and _toml(harness).startswith('type = "canvas"')
    assert m._take_fingerprint() != m._fingerprint
    (clone / "orphan_x.py").write_text("print(1)\n")
    with_ghost = _toml(harness)
    cut = harness.client.get("/api/canvases/delta?env=unstable&name=alpha&full=1").json()
    assert "ops" in cut and "ghost" not in json.dumps(cut["ops"]), cut
    res = harness.client.post("/api/canvases/sync/push", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200 and res.json()["ok"] is True, res.text
    assert [r["udfName"] for r in _rows(str(clone))] == ["ghost", "a", "orphan_x"]
    shipped = rtoml.loads(seen["tomls"][0])["canvas"]["nodes"]
    assert [r["udfName"] for r in shipped] == list(m._base_toml["nodes"]) == ["a", "orphan_x"]
    assert [e["detail"] for e in m._log.since(0)["events"]
            if e["action"] == "removed from server (no source file)"] == ["b"]
    assert m._base_files["canvas.toml"] == canvases_mod.hashlib.md5(
        seen["tomls"][0].encode()).hexdigest()
    trashed = list((harness.root / ".sync" / "trash" / "alpha").glob("*/canvas.toml"))
    assert [t.read_text() for t in trashed] == [with_ghost]


def test_a_push_does_not_wait_for_the_source_of_a_node_the_workbench_just_created(
        harness, tmp_path, monkeypatch, fake_agent):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    seen: dict = {}
    _capture_push(monkeypatch, seen)
    m = _start(harness)
    body = {**FRESH_NODE_BODY, "body_channel": True,
            "udfs": [{"slug": "fresh", "file": "fresh.py"}, {"slug": "a", "file": "a.py"}]}
    studio = body["dashboard_body"]["studioState"]
    body["dashboard_body"] = {"studioState": {
        "nodes": studio["nodes"] + [{"id": "n-a", "type": "simple-udf", "data": {"udfName": "a"}}],
        "edges": [{"source": "n-a", "target": "n-fresh"}]}}
    _snapshot(harness, 1, body)
    cut = harness.client.get("/api/canvases/delta?env=unstable&name=alpha").json()
    assert not [o for o in cut["ops"] if o["op"] in ("edges", "delete")], cut
    push = lambda: harness.client.post(  # noqa: E731
        "/api/canvases/sync/push", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    res = push()
    assert res.status_code == 200 and res.json()["ok"] is True, res.text
    assert 'udfName = "fresh"' not in seen["tomls"][0]
    with m._op_lock:
        m.apply_body("fresh", "fresh.py", canvas_snapshot.body_hash(""), "print(2)\n")
    _snapshot(harness, 2, body)
    assert push().json()["ok"] is True
    assert "x = 900" in seen["tomls"][1]
    assert canvas_snapshot.compact_state_from_disk(str(harness.clones / "alpha"))["edges"] == [
        ["a", "fresh"]]


def test_the_body_channel_reads_and_writes_lf_whatever_the_line_endings(
        harness, tmp_path, monkeypatch, fake_agent):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    m = _start(harness)
    path = harness.clones / "alpha" / "a.py"
    path.write_bytes(b"a1\r\n")
    with m._op_lock:
        first = m.apply_body("a", "a.py", canvas_snapshot.body_hash("a1\n"), "a2\r\nb\r\n")
        assert first["changed"] is True and path.read_bytes() == b"a2\nb\n"
        assert m.apply_body("a", "a.py", first["hash"], "a2\nb\n")["changed"] is False
        path.write_bytes(b"a2\r\nb\r\n")
        assert m.apply_body("a", "a.py", first["hash"], "a2\nb\n")["changed"] is False
    trashed = (harness.root / ".sync" / "trash" / "alpha").glob("*/a.py")
    assert [t.read_bytes() for t in trashed] == [b"a1\r\n"]


def test_a_body_never_overwrites_without_a_copy_when_a_read_fails(
        harness, tmp_path, monkeypatch, fake_agent):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    m = _start(harness)
    path = harness.clones / "alpha" / "a.py"
    path.write_bytes(b"a1\r\n")
    real, reads = canvas_snapshot._read_bytes, []
    monkeypatch.setattr(canvas_snapshot, "_read_bytes", lambda p: None if (
        p.endswith("a.py") and (reads.append(p) or len(reads) == 2)) else real(p))
    with m._op_lock:
        m.apply_body("a", "a.py", canvas_snapshot.body_hash("a1\n"), "a2\n")
    trashed = (harness.root / ".sync" / "trash" / "alpha").glob("*/a.py")
    assert path.read_bytes() == b"a1\r\n" or [t.read_bytes() for t in trashed] == [b"a1\r\n"]


def test_a_manual_push_that_landed_is_ok_even_if_the_clone_moved_during_it(
        harness, tmp_path, monkeypatch, fake_agent):
    """A write during the CLI run leaves the fold "pending" for a follow-up,
    but THIS push published: the intercept must not tell the session it
    failed."""
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    real = canvases_mod._SyncManager._run_push_cli

    def push_with_write(self, cli, copy_dir):
        (harness.clones / "alpha" / "a.py").write_text("written-during-push\n")
        return real(self, cli, copy_dir)

    monkeypatch.setattr(canvases_mod._SyncManager, "_run_push_cli", push_with_write)
    m = _start(harness)
    (harness.clones / "alpha" / "a.py").write_text("a2\n")
    res = harness.client.post("/api/canvases/sync/push", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    body = res.json()
    assert res.status_code == 200, res.text
    assert body["ok"] is True, body
    assert body["push_state"] == "pending" and m._dirty_since is not None, body
    assert body["push_seq"] == 1


def test_a_failed_manual_push_is_not_ok(harness, tmp_path, monkeypatch, fake_agent):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    _start(harness)
    harness.set_scenario({"pull_files": {}, "push_fail_lines": ["Error: node x has no file"]})
    res = harness.client.post("/api/canvases/sync/push", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.json()["ok"] is False and res.json()["push_state"] == "error", res.text


def test_fusedignored_files_stay_out_of_the_frozen_copy(
        harness, tmp_path, monkeypatch, fake_agent):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    clone = harness.clones / "alpha"
    seen: dict = {}
    _capture_push(monkeypatch, seen)
    mine = "scratch_*.csv\n\n\n# mine"
    (clone / ".fusedignore").write_text(mine)
    _start(harness)
    assert (clone / ".fusedignore").read_text().startswith(mine + "\n")
    (clone / ".fusedignore").chmod(0)
    canvases_mod._seed_clone_claude_files(str(clone), "alpha")
    (clone / ".fusedignore").chmod(0o644)
    (clone / "scratch_big.csv").write_text("x,y\n")
    harness.client.post("/api/canvases/sync/push", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    files = seen["files"][0]
    assert "scratch_big.csv" not in files and "CLAUDE.md" not in files, files
    assert ".fusedignore" in files and "a.py" in files, files


def test_a_benign_delta_refusal_is_not_an_error_and_a_good_cut_clears_one(
        harness, tmp_path, monkeypatch):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    m = _start(harness)
    cut = harness.client.get("/api/canvases/delta?env=unstable&name=alpha&full=1").json()
    harness.client.post("/api/canvases/delta/ack",
                        json={"env": ENV, "name": "alpha", "rev": cut["rev"], "ok": False,
                              "reason": "no frame"}, headers=GUARD)
    assert m._delta_error is None
    assert _state(harness)["legs"]["disk_to_embed"]["state"] != "error"
    cut = harness.client.get("/api/canvases/delta?env=unstable&name=alpha&full=1").json()
    harness.client.post("/api/canvases/delta/ack",
                        json={"env": ENV, "name": "alpha", "rev": cut["rev"], "ok": False,
                              "reason": "not hydrated yet"}, headers=GUARD)
    assert m._delta_error is None
    # Nothing but benign refusals so far: no frame has shown itself.
    assert m._frame_seen is False
    assert _state(harness)["legs"]["disk_to_embed"]["state"] == "idle"
    # A real refusal is an error until the next good cut (the frame's hello).
    cut = harness.client.get("/api/canvases/delta?env=unstable&name=alpha&full=1").json()
    harness.client.post("/api/canvases/delta/ack",
                        json={"env": ENV, "name": "alpha", "rev": cut["rev"], "ok": False,
                              "reason": "op 3: unknown node"}, headers=GUARD)
    assert _state(harness)["legs"]["disk_to_embed"]["state"] == "error"
    assert "unknown node" in _state(harness)["legs"]["disk_to_embed"]["reason"]
    harness.client.get("/api/canvases/delta?env=unstable&name=alpha&full=1")
    assert m._delta_error is None


# -- second review round --------------------------------------------------------

def test_the_quit_rung_terminates_a_push_in_flight(harness, tmp_path, monkeypatch):
    """shutdown() stops a push CLI rather than waiting PUSH_TIMEOUT for it (or
    leaving it to outlive the app): SIGTERM, the push folds as failed, the
    lock is released, all within a few seconds."""
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    monkeypatch.setattr(canvases_mod._SyncManager, "_push_argv",
                        lambda self, cli, copy_dir: [sys.executable, "-c",
                                                     "import time; time.sleep(60)"])
    monkeypatch.setattr(canvases_mod, "_QUITTING", False)  # restored after the test
    m = _start(harness)
    (harness.clones / "alpha" / "a.py").write_text("a2\n")
    results = []
    pusher = threading.Thread(target=lambda: results.append(harness.client.post(
        "/api/canvases/sync/push", json={"env": ENV, "name": "alpha"}, headers=GUARD)))
    pusher.start()
    assert _wait_for(lambda: m._push_proc is not None, timeout=5), "the push CLI never started"
    proc = m._push_proc
    t0 = time.time()
    canvases_mod.shutdown()
    elapsed = time.time() - t0
    pusher.join(5)
    assert elapsed < canvases_mod.PUSH_TERMINATE_GRACE_S + 2, elapsed
    assert proc.poll() is not None, "the push CLI outlived the quit"
    assert not pusher.is_alive()
    assert results and results[0].json()["ok"] is False, results
    assert m.push_state == "error" and m.push_seq == 0
    assert not (harness.root / ".sync" / "alpha.lock").exists()


def test_nested_or_slashed_fusedignore_rules_never_drop_a_published_file(
        harness, tmp_path, monkeypatch, fake_agent):
    """A file left out of the copy is DELETED server-side; one wrongly copied
    is still filtered by the CLI. So: root-level basename matches only, a
    leading "/" anchors, and a rule with an inner "/" is left to the CLI."""
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    clone = harness.clones / "alpha"
    seen: dict = {}
    _capture_push(monkeypatch, seen)
    _start(harness)
    (clone / "sub").mkdir()
    (clone / "sub" / "nested.csv").write_text("n\n")
    (clone / "root.csv").write_text("r\n")
    (clone / "build").mkdir()
    (clone / "build" / "out.txt").write_text("o\n")
    (clone / "secret.py").write_text("s\n")
    (clone / "sub" / "secret.py").write_text("s\n")
    with open(clone / ".fusedignore", "a") as f:
        f.write("*.csv\nbuild/\n/secret.py\nsrc/*.py\n")
    harness.client.post("/api/canvases/sync/push", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    copy_root = seen["files"][0]
    assert "root.csv" not in copy_root and "build" not in copy_root, copy_root
    assert "secret.py" not in copy_root and "sub" in copy_root, copy_root
    assert seen["sub"][0] == ["nested.csv", "secret.py"], seen["sub"]
    assert "secret" not in canvas_snapshot.node_files(str(clone))
    assert 'udfName = "secret"' not in seen["tomls"][0]


@pytest.mark.skipif(sys.platform == "win32", reason="flock is POSIX")
def test_a_failed_lock_write_closes_the_locked_fd(tmp_path, monkeypatch):
    from fused_render import canvas_sync_state as css

    path = str(tmp_path / ".sync" / "alpha.lock")

    def full(fd, record):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(css, "_write_fd", full)
    with pytest.raises(OSError):
        css.claim_lock(path)
    assert path not in css._HELD
    # The flock went with the fd: nobody holds it now.
    assert css.lock_holder(path) is None
    monkeypatch.undo()
    outcome, record = css.claim_lock(path)
    assert outcome in ("taken", "taken_over") and path in css._HELD
    assert css.release_lock(path, css._HELD[path][1])


def test_read_lock_retries_a_record_caught_mid_write(tmp_path):
    from fused_render import canvas_sync_state as css

    path = tmp_path / "alpha.lock"
    path.write_text("")
    timer = threading.Timer(0.005, lambda: path.write_text(
        json.dumps({"pid": 4321, "port": 7, "since": 1.0})))
    timer.start()
    try:
        assert css.read_lock(str(path)) == {"pid": 4321, "port": 7, "since": 1.0}
    finally:
        timer.join()
    path.write_text("{not json")
    assert css.read_lock(str(path)) is None
    assert css.read_lock(str(tmp_path / "missing.lock")) is None


# -- rowless files: the embed's new file, its node still in flight -------------

ROWLESS_BODY = {
    "dashboard_body": {"studioState": {"nodes": []}},
    "udfs": [{"slug": "fresh", "file": "fresh.py", "file_body": "print(2)\n"}],
}
FRESH_NODE_BODY = {
    "dashboard_body": {"studioState": {"nodes": [
        {"id": "n-fresh", "type": "simple-udf", "position": {"x": 900, "y": 10},
         "width": 300, "height": 200, "data": {"udfName": "fresh"}}]}},
    "udfs": [{"slug": "fresh", "file": "fresh.py", "file_body": "print(2)\n"}],
}


def _snapshot(harness, seq, body, gen=1):
    res = harness.client.post("/api/canvases/snapshot",
                              json={"env": ENV, "name": "alpha", "gen": gen, "seq": seq, "body": body},
                              headers=GUARD)
    assert res.status_code == 200, res.text
    return res.json()


def _toml(harness):
    return (harness.clones / "alpha" / "canvas.toml").read_text()


def _actions(harness):
    return [e["action"] for e in harness.client.get(
        "/api/canvases/sync/log?env=unstable&name=alpha").json()["events"]]


def test_a_rowless_file_gets_no_row_and_no_delta_op_until_its_node_arrives(
        harness, tmp_path, monkeypatch, fake_agent):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    seen: dict = {}
    _capture_push(monkeypatch, seen)
    m = _start(harness)
    _snapshot(harness, 1, ROWLESS_BODY)
    assert (harness.clones / "alpha" / "fresh.py").read_text() == "print(2)\n"
    assert "fresh" in m._rowless
    cut = harness.client.get("/api/canvases/delta?env=unstable&name=alpha&full=1").json()
    assert "ops" in cut, cut
    assert "fresh" not in json.dumps(cut["ops"]), cut["ops"]
    assert 'udfName = "fresh"' not in _toml(harness)
    res = harness.client.post("/api/canvases/sync/push", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200 and res.json()["ok"] is True, res.text
    assert "fresh.py" in seen["files"][0] and 'udfName = "fresh"' in seen["tomls"][0]
    assert 'udfName = "fresh"' not in _toml(harness) and "fresh" in m._rowless
    _snapshot(harness, 2, FRESH_NODE_BODY)
    assert m._rowless == set()
    toml = _toml(harness)
    assert 'udfName = "fresh"' in toml and "x = 900" in toml, toml


def test_a_rowless_file_deleted_in_the_embed_is_trashed_and_not_pushed_back(
        harness, tmp_path, monkeypatch, fake_agent):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    seen: dict = {}
    _capture_push(monkeypatch, seen)
    m = _start(harness)
    _snapshot(harness, 1, ROWLESS_BODY)
    _snapshot(harness, 2, EMPTY_SNAPSHOT)
    assert not (harness.clones / "alpha" / "fresh.py").exists()
    assert m._rowless == set()
    res = harness.client.post("/api/canvases/sync/push", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200, res.text
    assert "fresh.py" not in seen["files"][0]


def test_a_frame_reload_keeps_a_rowless_file_and_drops_a_fileless_row(
        harness, tmp_path, monkeypatch, fake_agent):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    m = _start(harness)
    _snapshot(harness, 1, ROWLESS_BODY)
    assert "fresh" in m._rowless
    _snapshot(harness, 2, {**FRESH_NODE_BODY, "body_channel": True, "udfs": [
        {"slug": "fresh", "file": "fresh.py"}, {"slug": "udf_1", "file": "udf_1.py"}],
        "dashboard_body": {"studioState": {
            "nodes": FRESH_NODE_BODY["dashboard_body"]["studioState"]["nodes"] + [
                {"id": "n-1", "type": "simple-udf", "data": {"udfName": "udf_1"}}],
            "edges": [{"source": "n-fresh", "target": "n-1"}]}}})
    assert m._rowless == set() and m._fileless == {"udf_1"}
    assert 'udfName = "udf_1"' in _toml(harness)
    (harness.clones / "alpha" / "late.py").write_text("print(3)\n")
    _snapshot(harness, 1, EMPTY_SNAPSHOT, gen=2)
    assert (harness.clones / "alpha" / "fresh.py").read_text() == "print(2)\n"
    assert m._rowless == set() and m._fileless == set()
    toml = _toml(harness)
    assert 'udfName = "fresh"' in toml and 'udfName = "udf_1"' not in toml and "edges = []" in toml
    assert 'udfName = "late"' not in toml


# -- third review round -------------------------------------------------------------

def test_an_empty_delta_keeps_a_node_the_frame_holds_without_its_file(
        harness, tmp_path, monkeypatch, fake_agent):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    m = _start(harness)
    body = {**FRESH_NODE_BODY, "body_channel": True,
            "udfs": [{"slug": "fresh", "file": "fresh.py"}, {"slug": "a", "file": "a.py"}]}
    studio = body["dashboard_body"]["studioState"]
    body["dashboard_body"] = {"studioState": {
        "nodes": studio["nodes"] + [{"id": "n-a", "type": "simple-udf", "data": {"udfName": "a"}}],
        "edges": [{"source": "n-a", "target": "n-fresh"}]}}
    _snapshot(harness, 1, body)
    cut = harness.client.get("/api/canvases/delta?env=unstable&name=alpha").json()
    assert [o["op"] for o in cut["ops"]] == ["upsert"], cut
    harness.client.post("/api/canvases/delta/ack",
                        json={"env": ENV, "name": "alpha", "rev": cut["rev"]}, headers=GUARD)
    for _ in range(2):
        cut = harness.client.get("/api/canvases/delta?env=unstable&name=alpha").json()
        assert cut["ops"] == [], cut
        assert "fresh" in m._embed_view["nodes"]


def test_a_write_after_the_pull_recheck_is_not_baselined_as_synced(
        harness, tmp_path, monkeypatch, fake_agent):
    """Window A of the force pull (Hard pull, the only wholesale one now): a
    file written after the `--dry-run` recheck read the folder (so the
    recheck says up to date) but before the re-baseline used to become part
    of the sync point — an edit the push would never ship. The pull now
    compares the disk against the moment `--force` landed and keeps such a
    write as a local edit."""
    _quiet_watcher(monkeypatch)
    shims = _cloned_shim_harness(harness, tmp_path, monkeypatch)
    m = _start(harness)
    m._remote = {"id": "c1", "last_updated": "t1", "udfs": {}}
    pulled = {**_BASE_FILES, "remote_udf.py": "print('x')\n"}
    harness.set_scenario({"pull_files": pulled})
    shims.set_manifest("t2")
    m.server_stale = {"since": time.time(), "udfs": [], "layout": True}

    real_run = subprocess.run

    def run(args, *a, **kw):
        out = real_run(args, *a, **kw)
        if "--dry-run" in args and "pull" in args:
            # Lands after the recheck read the folder.
            (harness.clones / "alpha" / "a.py").write_text("written-after-recheck\n")
        return out

    monkeypatch.setattr(canvases_mod.subprocess, "run", run)
    res = harness.client.post("/api/canvases/sync/pull",
                              json={"env": ENV, "name": "alpha", "hard": True}, headers=GUARD)
    monkeypatch.setattr(canvases_mod.subprocess, "run", real_run)
    assert res.status_code == 200 and res.json()["ok"] is True, res.text
    assert (harness.clones / "alpha" / "a.py").read_text() == "written-after-recheck\n"
    assert m._dirty_since is not None and m.push_state == "pending", m.push_state
    # Not part of the sync point: the next merge must read a.py as a local edit.
    assert (m._base_files or {}).get("a.py") != canvases_mod.hashlib.md5(
        b"written-after-recheck\n").hexdigest()
    assert "pull raced a local write" in _actions(harness)


def test_a_wholesale_pull_waits_for_a_live_claude_session(
        harness, tmp_path, monkeypatch, fake_agent):
    """A server move is HELD while a Claude run is live; the page's Pull
    brings it in anyway — the per-file merge (each file read under _op_lock
    right before deciding), never the CLI `--force` that used to wait for
    the session: a plain Pull is never wholesale now."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)
    shims = _cloned_shim_harness(harness, tmp_path, monkeypatch)
    _start(harness)
    assert _wait_for(lambda: (_manager()._remote or {}).get("last_updated") == "t1")
    remote = {**_BASE_FILES, "remote_udf.py": "print('x')\n"}
    shims.set_remote_files(remote)
    fake_agent.live = "run-abc"
    shims.set_manifest("t2")

    s2d = None
    assert _wait_for(lambda: _state(harness)["legs"]["server_to_disk"]["state"] == "stale")
    assert not (harness.clones / "alpha" / "remote_udf.py").exists()
    assert "server move held" in _actions(harness)
    body = _pull_when_stale(harness)
    assert body["ok"] is True, body
    forces = [c for c in harness.calls()
              if c[:3] == ["workbench", "canvas", "pull"] and "--force" in c]
    assert len(forces) == 1, forces  # the clone's only
    assert (harness.clones / "alpha" / "remote_udf.py").exists()
    s2d = _state(harness)["legs"]["server_to_disk"]
    assert s2d["state"] == "merged" and s2d["files"] == ["remote_udf.py"], s2d


def test_the_manual_push_refuses_over_a_server_change(harness, tmp_path, monkeypatch):
    """A push asked for over a held server move merges the move first (the
    watcher's own merge) and publishes; it refuses (409 server_changed, with
    the list) only when that merge cannot land — here the download fails."""
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    m = _start(harness)
    broken_zip = tmp_path / "broken_zip.py"
    broken_zip.write_text("import sys\nsys.exit(1)\n", encoding="utf-8")
    working = canvases_mod._shim_zip_command(None)
    monkeypatch.setattr(canvases_mod, "_shim_zip_command",
                        lambda cli: [sys.executable, str(broken_zip)])
    m.server_stale = {"since": time.time(),
                      "udfs": [{"slug": "a", "kind": "changed"}], "layout": False}
    res = harness.client.post("/api/canvases/sync/push", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 409, res.text
    body = res.json()
    assert body["code"] == "server_changed", body
    assert body["server_stale"]["udfs"] == [{"slug": "a", "kind": "changed"}]
    assert "a (changed)" in body["error"], body
    assert not [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "push"]]

    monkeypatch.setattr(canvases_mod, "_shim_zip_command", lambda cli: working)
    res = harness.client.post("/api/canvases/sync/push", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200 and res.json()["ok"] is True, res.text
    assert m.server_stale is None


def test_a_rebaseline_during_a_scan_does_not_mark_the_clone_pending(
        harness, tmp_path, monkeypatch, fake_agent):
    """A Pull (request thread) re-baselines `_fingerprint` while the watcher is
    mid-walk: that walk's reading predates the new baseline and must be
    discarded (`_fp_gen`), not compared — or the pull's own writes read as a
    local edit and the clone goes "pending"."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 30.0)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    real = canvases_mod._SyncManager._take_fingerprint
    armed, fired = threading.Event(), threading.Event()

    def take(self):
        if armed.is_set() and threading.current_thread() is self.thread:
            armed.clear()
            # The reading from before the pull (a file it deleted is still
            # there), and the pull's re-baseline landing mid-walk.
            stale = {**real(self), "ghost.py": (1.0, 1)}
            self._fingerprint = real(self)
            fired.set()
            return stale
        return real(self)

    monkeypatch.setattr(canvases_mod._SyncManager, "_take_fingerprint", take)
    m = _start(harness)
    time.sleep(0.2)
    assert m._dirty_since is None and m.push_state == "idle"
    armed.set()
    assert fired.wait(3), "the scan never ran"
    time.sleep(0.3)  # several more ticks on the real disk
    assert m._dirty_since is None, "a stale mid-walk reading marked the clone dirty"
    assert m.push_state == "idle"


def test_the_watcher_tick_keeps_the_live_run_cache_sync_state_reads(
        harness, tmp_path, monkeypatch):
    """Only the watcher scans RUNS for a live session (`agent_run_id()` every
    tick, clean clone or not); sync/state reads the cached answer — the pending
    push's reason — and never pays for a scan itself."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    agent = _FakeAgent(live="run-xyz")
    monkeypatch.setattr(canvases_mod, "_agent_module", lambda: agent)
    monkeypatch.setattr(canvases_mod, "AGENT_LIVE_CACHE_S", 0.3)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    m = _start(harness)
    # Clean clone, nothing to debounce: the watcher still refreshes the cache.
    assert _wait_for(lambda: len(agent.calls) >= 2, timeout=3), agent.calls
    m.push_state = "pending"
    m._dirty_since = time.time()
    before = len(agent.calls)
    for _ in range(5):
        leg = _state(harness)["legs"]["disk_to_server"]
        assert leg["reason"] == "waiting for the Claude session in this folder to finish", leg
    assert len(agent.calls) - before <= 1, (
        "sync/state paid for the RUNS scan instead of reading the watcher's cache",
        agent.calls)


# -- hand-over: sync/release + sync/takeover -----------------------------------

def test_release_stops_this_processes_watcher_and_drops_the_lock(harness, tmp_path, monkeypatch):
    """A peer's sync/takeover asks us to release: the watcher stops, the lock
    file goes, and the page here reads "no watcher" on its next state."""
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    m = _start(harness)
    lock = harness.root / ".sync" / "alpha.lock"
    assert lock.exists()
    res = harness.client.post("/api/canvases/sync/release", json={"env": ENV, "name": "alpha"},
                              headers=GUARD)
    assert res.status_code == 200, res.text
    assert res.json()["released"] is True
    assert m.stop_event.is_set() and not m.thread.is_alive()
    assert not lock.exists()
    assert (ENV, "alpha") not in canvases_mod._syncs
    assert (ENV, "alpha") not in canvases_mod._HANDING_OVER
    state = harness.client.get("/api/canvases/sync/state?env=unstable&name=alpha").json()
    assert state["watching"] is False and state["owner"] is None
    # Nothing to give: no watcher ran here.
    again = harness.client.post("/api/canvases/sync/release", json={"env": ENV, "name": "alpha"},
                                headers=GUARD)
    assert again.status_code == 200 and again.json()["released"] is False
    # Guarded like every write.
    assert harness.client.post("/api/canvases/sync/release",
                               json={"env": ENV, "name": "alpha"}).status_code == 403


class _Running:
    def poll(self):
        return None


def test_release_waits_for_a_publish_then_refuses_if_it_outlasts_the_wait(
        harness, tmp_path, monkeypatch):
    """Dropping the lock under a running push CLI would let the taker push
    over it — the two-writer race the lock prevents. The release waits for
    the push (a dirty clone pushes seconds after it opens, right when a
    second page asks); past RELEASE_PUSH_WAIT_S it is `busy`, lock kept."""
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    monkeypatch.setattr(canvases_mod, "RELEASE_PUSH_WAIT_S", 0.6)
    m = _start(harness)
    lock = harness.root / ".sync" / "alpha.lock"
    m._push_proc = _Running()
    try:
        t0 = time.monotonic()
        res = harness.client.post("/api/canvases/sync/release", json={"env": ENV, "name": "alpha"},
                                  headers=GUARD)
        assert res.status_code == 409 and res.json()["code"] == "busy", res.text
        assert time.monotonic() - t0 >= 0.5, "did not wait for the push"
        assert lock.exists() and (ENV, "alpha") in canvases_mod._syncs
    finally:
        m._push_proc = None
        _stop_sync("alpha")


def test_release_waits_for_a_pull_too(harness, tmp_path, monkeypatch):
    """A pull writes the clone as much as a push: not a lock to drop under."""
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    monkeypatch.setattr(canvases_mod, "RELEASE_PUSH_WAIT_S", 0.5)
    m = _start(harness)
    lock = harness.root / ".sync" / "alpha.lock"
    m._pull_in_flight = True
    try:
        res = harness.client.post("/api/canvases/sync/release", json={"env": ENV, "name": "alpha"},
                                  headers=GUARD)
        assert res.status_code == 409 and res.json()["code"] == "busy", res.text
        assert lock.exists() and (ENV, "alpha") in canvases_mod._syncs
        assert (ENV, "alpha") not in canvases_mod._HANDING_OVER
    finally:
        m._pull_in_flight = False
        _stop_sync("alpha")


def test_own_sync_start_is_held_off_while_handing_over(harness, tmp_path, monkeypatch):
    """The owner's page self-heals through sync/start the moment its watcher
    goes; under the gate it gets `busy` (it retries), never a new watcher on
    the still-held flock."""
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    key = (ENV, "alpha")
    with canvases_mod._SYNC_LOCK:
        canvases_mod._HANDING_OVER.add(key)
    try:
        res = harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"},
                                  headers=GUARD)
        assert res.status_code == 409 and res.json()["code"] == "busy", res.text
        assert "handed over" in res.json()["error"]
        assert key not in canvases_mod._syncs
    finally:
        with canvases_mod._SYNC_LOCK:
            canvases_mod._HANDING_OVER.discard(key)
    res = harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"},
                              headers=GUARD)
    assert res.status_code == 200, res.text
    _stop_sync("alpha")


def test_release_goes_through_once_the_publish_ends(harness, tmp_path, monkeypatch):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    monkeypatch.setattr(canvases_mod, "RELEASE_PUSH_WAIT_S", 5.0)
    m = _start(harness)
    lock = harness.root / ".sync" / "alpha.lock"
    m._push_proc = _Running()
    threading.Timer(0.5, lambda: setattr(m, "_push_proc", None)).start()
    t0 = time.monotonic()
    res = harness.client.post("/api/canvases/sync/release", json={"env": ENV, "name": "alpha"},
                              headers=GUARD)
    assert res.status_code == 200 and res.json()["released"] is True, res.text
    assert 0.4 <= time.monotonic() - t0 < 4.0
    assert not lock.exists() and (ENV, "alpha") not in canvases_mod._syncs


@pytest.mark.skipif(sys.platform == "win32", reason="flock is POSIX")
def test_takeover_asks_the_owner_to_release_then_starts_here(harness, tmp_path, monkeypatch):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    lock = harness.root / ".sync" / "alpha.lock"
    lock.parent.mkdir(parents=True, exist_ok=True)
    other = subprocess.Popen([sys.executable, "-c", _HOLDER, str(lock)],
                             stdout=subprocess.PIPE, text=True)
    asked: list[tuple[int, str, str]] = []

    def fake_release(port, env, name):
        asked.append((port, env, name))
        # The owner honours the request: its watcher stops and its lock goes
        # (here: the holder process ends, which drops its flock).
        other.kill()
        other.wait()
        return 200, {"released": True, "name": name, "env": env}

    monkeypatch.setattr(canvases_mod, "_ask_peer_release", fake_release)
    try:
        assert other.stdout.readline().strip() == "ready"
        res = harness.client.post("/api/canvases/sync/takeover", json={"env": ENV, "name": "alpha"},
                                  headers=GUARD)
        assert res.status_code == 200, res.text
        assert res.json()["name"] == "alpha" and res.json()["dir"]
        assert asked == [(4242, ENV, "alpha")]
        assert json.loads(lock.read_text())["pid"] == os.getpid()
        assert (ENV, "alpha") in canvases_mod._syncs
    finally:
        if other.poll() is None:
            other.kill()
            other.wait()
        _stop_sync("alpha")


@pytest.mark.skipif(sys.platform == "win32", reason="flock is POSIX")
def test_takeover_from_an_owner_that_cannot_hand_over_keeps_its_lock(harness, tmp_path, monkeypatch):
    """An owner without the release route (an older build) answers 404; one
    mid-publish answers busy; one that does not answer at all is
    `owner_unreachable`, with `can_force_quit` (the holder is a live Python
    process like ours). All come back as the page's 409 with the reason, and
    the owner's lock is untouched."""
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    lock = harness.root / ".sync" / "alpha.lock"
    lock.parent.mkdir(parents=True, exist_ok=True)
    other = subprocess.Popen([sys.executable, "-c", _HOLDER, str(lock)],
                             stdout=subprocess.PIPE, text=True)
    answers = {}
    monkeypatch.setattr(canvases_mod, "_ask_peer_release", lambda port, env, name: answers["next"])
    try:
        assert other.stdout.readline().strip() == "ready"
        for answer, code, needle in (
                ((404, {}), "owner_too_old", "older Fused"),
                ((409, {"code": "busy", "error": "canvas is publishing"}), "busy", "publishing"),
                ((None, {}), "owner_unreachable", "nothing answered"),
        ):
            answers["next"] = answer
            res = harness.client.post("/api/canvases/sync/takeover",
                                      json={"env": ENV, "name": "alpha"}, headers=GUARD)
            assert res.status_code == 409, res.text
            body = res.json()
            assert body["code"] == code and needle in body["error"], body
            if code == "owner_unreachable":
                assert body["can_force_quit"] is True, body
            assert body["owner"]["pid"] == other.pid and body["owner"]["port"] == 4242
            assert (ENV, "alpha") not in canvases_mod._syncs
            assert json.loads(lock.read_text())["pid"] == other.pid
    finally:
        other.kill()
        other.wait()


@pytest.mark.skipif(sys.platform == "win32", reason="flock is POSIX")
def test_takeover_never_asks_this_servers_own_port(harness, tmp_path, monkeypatch):
    """A card naming OUR port (a predecessor that lost the port to us after an
    update's restart) is never asked — that would be asking ourselves,
    `released: false`, and a Take over that visibly does nothing. It is
    `owner_unreachable` straight away, lock untouched."""
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    lock = harness.root / ".sync" / "alpha.lock"
    lock.parent.mkdir(parents=True, exist_ok=True)
    other = subprocess.Popen([sys.executable, "-c", _HOLDER, str(lock)],
                             stdout=subprocess.PIPE, text=True)
    asked = []
    monkeypatch.setattr(canvases_mod, "_ask_peer_release",
                        lambda port, env, name: asked.append(port) or (200, {"released": False}))
    monkeypatch.setattr(canvas_sync_state, "server_port", lambda: 4242)
    try:
        assert other.stdout.readline().strip() == "ready"
        res = harness.client.post("/api/canvases/sync/takeover",
                                  json={"env": ENV, "name": "alpha"}, headers=GUARD)
        assert res.status_code == 409, res.text
        body = res.json()
        assert body["code"] == "owner_unreachable" and "own" in body["error"], body
        assert asked == []
        assert json.loads(lock.read_text())["pid"] == other.pid
    finally:
        other.kill()
        other.wait()


@pytest.mark.skipif(sys.platform == "win32", reason="flock is POSIX")
def test_force_quit_owner_signals_only_an_unanswering_fused_process(harness, tmp_path, monkeypatch):
    """The user's Force quit: a holder that still answers `release` is NOT
    signalled (it is a live owner); one that does not answer gets SIGTERM, the
    lock frees, and the next start here is a plain claim."""
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    lock = harness.root / ".sync" / "alpha.lock"
    lock.parent.mkdir(parents=True, exist_ok=True)
    other = subprocess.Popen([sys.executable, "-c", _HOLDER, str(lock)],
                             stdout=subprocess.PIPE, text=True)
    answers = {"next": (200, {"released": False})}
    monkeypatch.setattr(canvases_mod, "_ask_peer_release", lambda port, env, name: answers["next"])
    try:
        assert other.stdout.readline().strip() == "ready"
        res = harness.client.post("/api/canvases/sync/force_quit_owner",
                                  json={"env": ENV, "name": "alpha"}, headers=GUARD)
        assert res.status_code == 409, res.text
        assert "still answers" in res.json()["error"]
        assert other.poll() is None
        # A 404 is an answer too: a live owner on a build without the release
        # route (`owner_too_old`). Never signalled.
        answers["next"] = (404, {})
        res = harness.client.post("/api/canvases/sync/force_quit_owner",
                                  json={"env": ENV, "name": "alpha"}, headers=GUARD)
        assert res.status_code == 409, res.text
        assert other.poll() is None
        answers["next"] = (None, {})
        res = harness.client.post("/api/canvases/sync/force_quit_owner",
                                  json={"env": ENV, "name": "alpha"}, headers=GUARD)
        assert res.status_code == 200, res.text
        body = res.json()
        assert body["signalled"] is True and body["freed"] is True and body["pid"] == other.pid
        assert other.wait(timeout=5) is not None
        res = harness.client.post("/api/canvases/sync/start",
                                  json={"env": ENV, "name": "alpha"}, headers=GUARD)
        assert res.status_code == 200, res.text
    finally:
        if other.poll() is None:
            other.kill()
        other.wait()
        canvases_mod._stop_manager(ENV, "alpha")


def test_is_fused_process_recognises_a_relocated_leftover_by_argv(monkeypatch):
    """A Linux AppImage child (`python3 -I -m fused_render.cli serve` under a
    per-launch mount) or a pip `fused-render serve` from another venv has an
    interpreter path unlike ours and no app name in it: the argv rule finds
    it. A repo path that merely contains `fused-render` does not."""
    monkeypatch.setattr(canvas_sync_state, "pid_alive", lambda pid: True)
    monkeypatch.setattr(canvas_sync_state, "process_executable",
                        lambda pid: "/tmp/.mount_FusedAB12/usr/bin/python3" if pid != os.getpid()
                        else sys.executable)
    cases = {
        4001: (["/tmp/.mount_FusedAB12/usr/bin/python3", "-I", "-m", "fused_render.cli", "serve"], True),
        4002: (["/home/u/.venvs/x/bin/python", "/home/u/.venvs/x/bin/fused-render", "serve"], True),
        4003: ([r"C:\Py\python.exe", r"C:\Py\Scripts\fused-render.exe", "serve"], True),
        4004: (["/usr/bin/python3", "/Users/u/Documents/fused-dev/fused-render/scripts/dev.sh"], False),
        4005: (["node", "/Users/u/fused-render/frontend/node_modules/.bin/vite"], False),
    }
    monkeypatch.setattr(canvas_sync_state, "process_argv", lambda pid: cases[pid][0])
    for pid, (_argv, expected) in cases.items():
        assert canvases_mod._is_fused_process(pid) is expected, pid


def test_takeover_of_a_free_clone_is_a_plain_start(harness, tmp_path, monkeypatch):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    monkeypatch.setattr(canvases_mod, "_ask_peer_release",
                        lambda *a: pytest.fail("nobody to ask"))
    res = harness.client.post("/api/canvases/sync/takeover", json={"env": ENV, "name": "alpha"},
                              headers=GUARD)
    assert res.status_code == 200, res.text
    assert (ENV, "alpha") in canvases_mod._syncs
    _stop_sync("alpha")


def test_a_row_the_session_adds_inside_a_folder_is_the_only_row_the_push_ships(
        harness, tmp_path, monkeypatch):
    _quiet_watcher(monkeypatch)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    seen: dict = {}
    _capture_push(monkeypatch, seen)
    _start(harness)
    (harness.clones / "alpha" / "foo.md").write_text("# foo\n")
    harness.client.get("/api/canvases/delta?env=unstable&name=alpha&full=1")
    with open(harness.clones / "alpha" / "canvas.toml", "a") as fh:
        fh.write('\n[[canvas.nodes]]\nudfName = "Docs"\nfolderName = "Docs"\ntype = "udf-folder"\n'
                 'x = 0\ny = 0\nchildUdfOrder = ["foo"]\n\n'
                 '[[canvas.nodes]]\nudfName = "foo"\nx = 12\ny = 34\n')
    res = harness.client.post("/api/canvases/sync/push", json={"env": ENV, "name": "alpha"},
                              headers=GUARD)
    assert res.status_code == 200 and res.json()["ok"] is True, res.text
    foo = [r for r in _rows(harness.clones / "alpha") if r["udfName"] == "foo"]
    assert len(foo) == 1 and (foo[0]["x"], foo[0]["y"]) == (12, 34), foo
    assert seen["tomls"][0].count('udfName = "foo"') == 1, seen["tomls"][0]


# -- the revision spine (2026-11-11): revision moves, CAS push, lease, turn end --


def _revision_clone(harness, tmp_path, monkeypatch, revision=1):
    """A clone synced against a server WITH the revision spine: base and
    manifest at `revision`, the watcher quiet (the test drives it)."""
    _quiet_watcher(monkeypatch)
    shims = _cloned_shim_harness(harness, tmp_path, monkeypatch)
    shims.seed_base("alpha", _BASE_FILES, "t1", revision=revision)
    shims.set_manifest("t1", revision=revision)
    return shims, _start(harness)


def _poll(m):
    with m._flight_lock:
        m._poll_and_merge()


def _sync_json(harness):
    return json.loads((harness.root / ".sync" / "alpha.json").read_text())


def test_a_move_is_a_revision_change_when_both_manifests_carry_one():
    moved = canvases_mod._SyncManager._remote_moved
    a = {"id": "c1", "revision": 4, "last_updated": "t1", "udfs": {"x": {"hash": "h1"}}}
    # Stamps and hashes moved, revision did not: no move (a re-serialised body).
    assert not moved(a, {**a, "last_updated": "t9", "udfs": {"x": {"hash": "h9"}}})
    assert moved(a, {**a, "revision": 5})
    # A canvas deleted and re-created restarts at revision 1 under a new id.
    assert moved(a, {**a, "id": "c2"})
    # An old server (no revision on one side): the stamp/hash rule.
    old = {k: v for k, v in a.items() if k != "revision"}
    assert moved(old, {**old, "last_updated": "t2"})
    assert not moved(old, {**a})


def test_a_revision_move_with_the_same_bytes_rebaselines(harness, tmp_path, monkeypatch, fake_agent):
    """The HLS_Tiff trace: the revision moves and a widget's server hash moves
    with it, yet the exported bytes are the sync point's — rebaselined (new
    base_revision persisted), nothing merged, nothing held."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)  # first look
    assert m._base_revision == 1
    shims.set_manifest("t2", {"a": {"hash": "moved", "last_updated": "t2"}}, revision=2)
    _poll(m)
    assert m.server_stale is None and m.merge_seq == 0
    assert m._remote["revision"] == 2 and m._base_revision == 2
    assert _sync_json(harness)["base_revision"] == 2
    assert _sync_json(harness)["collection_id"] == "c1"
    assert "server moved, same bytes, rebaselined" in _actions(harness)


def test_an_idle_clone_merges_a_server_move_by_itself(harness, tmp_path, monkeypatch, fake_agent):
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    (harness.clones / "alpha" / "a.py").write_text("a-local\n")
    shims.set_remote_files({**_BASE_FILES, "b.py": "b2\n"})
    shims.set_manifest("t2", revision=5)
    _poll(m)
    assert (harness.clones / "alpha" / "b.py").read_text() == "b2\n"
    assert (harness.clones / "alpha" / "a.py").read_text() == "a-local\n"
    assert m.server_stale is None and m._base_revision == 5
    assert m._dirty_since is not None and m.push_state == "pending"  # a.py ships next
    s2d = _state(harness)["legs"]["server_to_disk"]
    assert s2d["state"] == "merged" and s2d["files"] == ["b.py"], s2d
    log = [json.loads(line) for line in
           (harness.root / ".sync" / "alpha.log").read_text().splitlines()]
    assert any(e["action"] == "server merged" and "b.py" in e["detail"] for e in log), log


def test_a_move_is_held_while_a_run_is_live_and_merged_after(harness, tmp_path, monkeypatch,
                                                             fake_agent):
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    fake_agent.live = "run-1"
    m.agent_run_id(fresh=True)
    m.hook_post("s1")  # the session's first call: cursor set
    shims.set_remote_files({**_BASE_FILES, "b.py": "b2\n"})
    shims.set_manifest("t2", revision=2)
    _poll(m)
    assert m.server_stale is not None and m._held_for_run
    assert m.server_stale["files"] == [{"path": "b.py", "kind": "changed", "identical": False}]
    assert (harness.clones / "alpha" / "b.py").read_text() == "b1\n"
    note = m.hook_post("s1")["context"]
    assert "Server has changes to b.py; they will be merged when your turn ends." in note
    s2d = _state(harness)["legs"]["server_to_disk"]
    assert s2d["state"] == "stale" and s2d["all_identical"] is False, s2d

    fake_agent.live = ""
    m.agent_run_id(fresh=True)
    m._tick()  # the first tick after the run: merges
    assert (harness.clones / "alpha" / "b.py").read_text() == "b2\n"
    assert m.server_stale is None and m.merge_seq == 1
    note = m.hook_post("s1")["context"]
    assert ("The canvas changed on the server and was merged into this folder: b.py. "
            "Re-read them before editing.") in note


def test_identical_server_files_say_nothing_will_change(harness, tmp_path, monkeypatch, fake_agent):
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    fake_agent.live = "run-1"
    m.agent_run_id(fresh=True)
    (harness.clones / "alpha" / "b.py").write_text("b2\n")  # the same edit, made here too
    shims.set_remote_files({**_BASE_FILES, "b.py": "b2\n"})
    shims.set_manifest("t2", revision=2)
    _poll(m)
    s2d = _state(harness)["legs"]["server_to_disk"]
    assert s2d["state"] == "stale" and s2d["all_identical"] is True, s2d
    assert s2d["files"] == [{"path": "b.py", "kind": "changed", "identical": True}]


def _push_argvs(harness):
    return [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "push"]]


def test_a_push_carries_if_match_and_merges_then_retries_on_412(harness, tmp_path, monkeypatch,
                                                               fake_agent):
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    harness.set_scenario({"pull_files": _BASE_FILES, "push_exit_codes": [3, 0],
                          "push_revision": 7})
    real = canvases_mod._SyncManager._run_push_cli

    def run(self, cli, copy_dir):
        proc = real(self, cli, copy_dir)
        if proc.returncode == 3:  # the server moved in the meantime
            shims.set_remote_files({**_BASE_FILES, "b.py": "b2\n"})
            shims.set_manifest("t2", revision=6)
        return proc

    monkeypatch.setattr(canvases_mod._SyncManager, "_run_push_cli", run)
    (harness.clones / "alpha" / "a.py").write_text("a-local\n")
    with m._flight_lock:
        assert m._push() == "done"
    argvs = _push_argvs(harness)
    assert [a[a.index("--if-match") + 1] for a in argvs] == ["1", "6"], argvs
    assert (harness.clones / "alpha" / "b.py").read_text() == "b2\n"
    assert m.push_seq == 1 and m.push_state == "idle" and m.last_error is None
    assert m._base_revision == 7 and _sync_json(harness)["base_revision"] == 7
    assert "push conflict" in _actions(harness)


def test_a_second_412_leaves_the_push_pending_not_failed(harness, tmp_path, monkeypatch,
                                                         fake_agent):
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    harness.set_scenario({"pull_files": _BASE_FILES, "push_exit_codes": [3, 3]})
    (harness.clones / "alpha" / "a.py").write_text("a-local\n")
    with m._flight_lock:
        m._push()
    assert len(_push_argvs(harness)) == 2
    assert m.push_state == "pending" and m.last_error is None and m._dirty_since is not None
    assert m.push_seq == 0
    assert _actions(harness).count("push conflict") == 2


def test_an_old_cli_without_if_match_pushes_unconditionally(harness, tmp_path, monkeypatch,
                                                            fake_agent):
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    harness.set_scenario({"pull_files": _BASE_FILES, "push_no_if_match": True})
    (harness.clones / "alpha" / "a.py").write_text("a-local\n")
    with m._flight_lock:
        m._push()
    argvs = _push_argvs(harness)
    assert "--if-match" in argvs[0] and "--if-match" not in argvs[1], argvs
    assert m.push_seq == 1 and m._cas_unsupported
    assert "push without CAS" in _actions(harness)


def test_a_push_refused_as_leased_is_held_with_the_owner(harness, tmp_path, monkeypatch,
                                                         fake_agent):
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    harness.set_scenario({"pull_files": _BASE_FILES, "push_exit_codes": [4]})
    (harness.clones / "alpha" / "a.py").write_text("a-local\n")
    with m._flight_lock:
        m._push()
    assert m.status()["push_state"] == "held" and m.last_error is None
    s = _state(harness)
    assert s["legs"]["disk_to_server"]["state"] == "held"
    assert s["legs"]["disk_to_server"]["reason"] == "checked out by fused-render:bob@other"
    assert s["legs"]["server_to_disk"]["state"] == "leased"
    assert s["lease"] == {"owner": "fused-render:bob@other",
                          "lease_until": "2999-01-01T00:00:00Z", "mine": False}


_LEASE_SHIM = """
import json, os, sys
with open(os.environ["FAKE_LEASE_LOG"], "a") as f:
    f.write(json.dumps(sys.argv[1:]) + "\\n")
sys.stdout.write(open(os.environ["FAKE_LEASE"]).read())
"""


def test_the_lease_heartbeat_acquires_holds_and_releases(harness, tmp_path, monkeypatch,
                                                         fake_agent):
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    shim = tmp_path / "lease_shim.py"
    shim.write_text(_LEASE_SHIM)
    answer, log = tmp_path / "lease.json", tmp_path / "lease.log"
    monkeypatch.setenv("FAKE_LEASE", str(answer))
    monkeypatch.setenv("FAKE_LEASE_LOG", str(log))
    monkeypatch.setattr(canvases_mod, "_shim_lease_command", lambda cli: [sys.executable, str(shim)])
    _poll(m)  # first look: the collection id and revision are known now

    answer.write_text(json.dumps({"ok": True, "owner": m._lease_owner,
                                  "lease_until": "2999-01-01T00:00:00Z"}))
    m._lease_tick()
    assert _state(harness)["lease"]["mine"] is True
    assert "lease acquired" in _actions(harness)
    first = json.loads(log.read_text().splitlines()[0])
    assert first == ["acquire", "c1", m._lease_owner, str(canvases_mod.LEASE_TTL_S)]

    answer.write_text(json.dumps({"ok": False, "code": "leased", "owner": "fused-render:bob@x",
                                  "lease_until": "2999-01-01T00:00:00Z"}))
    m._lease_next_at = 0
    m._lease_tick()
    assert m._leased_elsewhere()
    assert _state(harness)["legs"]["server_to_disk"]["reason"] == "checked out by fused-render:bob@x"

    answer.write_text(json.dumps({"ok": True, "owner": m._lease_owner, "lease_until": "z"}))
    m._lease_next_at = 0
    m._lease_tick()
    assert not m._leased_elsewhere()
    answer.write_text(json.dumps({"ok": True}))
    _stop_sync("alpha")
    assert json.loads(log.read_text().splitlines()[-1])[0] == "release"


def test_an_old_fused_py_disables_the_lease_once(harness, tmp_path, monkeypatch, fake_agent):
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    shim = tmp_path / "lease_shim.py"
    shim.write_text(_LEASE_SHIM)
    answer = tmp_path / "lease.json"
    answer.write_text(json.dumps({"ok": False, "code": "unsupported"}))
    monkeypatch.setenv("FAKE_LEASE", str(answer))
    monkeypatch.setenv("FAKE_LEASE_LOG", str(tmp_path / "lease.log"))
    monkeypatch.setattr(canvases_mod, "_shim_lease_command", lambda cli: [sys.executable, str(shim)])
    _poll(m)
    m._lease_tick()
    m._lease_next_at = 0
    m._lease_tick()
    assert m._lease_disabled and _actions(harness).count("lease unsupported") == 1


def test_the_stop_hook_publishes_the_turn(harness, tmp_path, monkeypatch, fake_agent):
    """The turn ended (Stop hook): a held server move merges first, then the
    folder publishes — while the run is still live, which holds the debounce."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    fake_agent.live = "run-1"
    m.agent_run_id(fresh=True)
    (harness.clones / "alpha" / "a.py").write_text("a-from-claude\n")
    shims.set_remote_files({**_BASE_FILES, "b.py": "b2\n"})
    shims.set_manifest("t2", revision=2)
    _poll(m)
    assert m.server_stale is not None
    res = harness.client.post("/api/canvases/agent/hook", headers=GUARD, json={
        "event": "stop", "session_id": "s1", "cwd": str(harness.clones / "alpha")})
    assert res.status_code == 200 and res.json() == {}
    assert _wait_for(lambda: m.push_seq == 1), _actions(harness)
    assert (harness.clones / "alpha" / "b.py").read_text() == "b2\n"
    argv = _push_argvs(harness)[-1]
    assert argv[argv.index("--if-match") + 1] == "2"
    assert "turn end" in _actions(harness)


def test_sync_state_files_reports_pending_files_and_revisions(harness, tmp_path, monkeypatch,
                                                              fake_agent):
    shims, m = _revision_clone(harness, tmp_path, monkeypatch, revision=3)
    _poll(m)
    (harness.clones / "alpha" / "a.py").write_text("a-local\n")
    (harness.clones / "alpha" / "new.py").write_text("n\n")
    s = harness.client.get("/api/canvases/sync/state?env=unstable&name=alpha&files=1").json()
    assert s["pending_files"] == 2 and s["base_revision"] == 3 and s["server_revision"] == 3
    assert "pending_files" not in _state(harness)


def test_a_server_delete_beats_a_local_drag_of_the_same_node(harness, tmp_path, monkeypatch,
                                                             fake_agent):
    """The server deleted node b (file and row) while this clone had only
    MOVED b's row (a frame drag): the merge removes b.py and must drop the
    row too — a fileless row would keep disk, server and frame apart for
    good (the push leaves it out of the copy)."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    clone = harness.clones / "alpha"
    rows = [{"udfName": "a", "x": 0, "y": 0}, {"udfName": "b", "x": 0, "y": 400}]
    toml = rtoml.dumps({"type": "canvas", "canvas": {"nodes": rows, "edges": []}})
    (clone / "canvas.toml").write_text(toml)
    shims.set_remote_files({**_BASE_FILES, "canvas.toml": toml})
    with m._op_lock:
        m._set_sync_point()
        m._save_base()
    _poll(m)
    # Local: drag b. Server: delete b (file and row).
    (clone / "canvas.toml").write_text(rtoml.dumps(
        {"type": "canvas", "canvas": {"nodes": [rows[0], dict(rows[1], x=250)], "edges": []}}))
    remote = {k: v for k, v in _BASE_FILES.items() if k != "b.py"}
    remote["canvas.toml"] = rtoml.dumps({"type": "canvas", "canvas": {"nodes": [rows[0]],
                                                                       "edges": []}})
    shims.set_remote_files(remote)
    shims.set_manifest("t2", revision=2)
    _poll(m)
    assert not (clone / "b.py").exists()
    assert [r["udfName"] for r in _rows(str(clone))] == ["a"]
    assert m.server_stale is None and m.merge_seq == 1


def test_a_server_delete_beats_a_local_body_edit_of_the_same_node(harness, tmp_path, monkeypatch,
                                                                  fake_agent):
    """Owner rule (co-edit audit 2026-11-10): a delete wins over an edit it
    never saw. The server deleted b while this clone edited b.py: the file
    goes (a trash copy kept, the log names it) and so does its row — never a
    default row resurrecting the node with its layout lost."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    clone = harness.clones / "alpha"
    rows = [{"udfName": "a", "x": 0, "y": 0}, {"udfName": "b", "x": 0, "y": 400}]
    toml = rtoml.dumps({"type": "canvas", "canvas": {"nodes": rows, "edges": []}})
    (clone / "canvas.toml").write_text(toml)
    shims.set_remote_files({**_BASE_FILES, "canvas.toml": toml})
    with m._op_lock:
        m._set_sync_point()
        m._save_base()
    _poll(m)
    (clone / "b.py").write_text("b-edited-here\n")
    remote = {k: v for k, v in _BASE_FILES.items() if k != "b.py"}
    remote["canvas.toml"] = rtoml.dumps({"type": "canvas", "canvas": {"nodes": [rows[0]],
                                                                       "edges": []}})
    shims.set_remote_files(remote)
    shims.set_manifest("t2", revision=2)
    _poll(m)
    assert not (clone / "b.py").exists()
    assert [r["udfName"] for r in _rows(str(clone))] == ["a"]
    trashed = list((harness.root / ".sync" / "trash" / "alpha").glob("*/b.py"))
    assert trashed and trashed[0].read_text() == "b-edited-here\n"
    assert "server delete won over a local edit" in _actions(harness)
    # Nothing brings it back: the push reconciles no default row for it.
    with m._flight_lock:
        m._push()
    assert [r["udfName"] for r in _rows(str(clone))] == ["a"]


def test_a_delta_cut_behind_an_unacked_one_is_diffed_against_it(harness, tmp_path, monkeypatch,
                                                                 fake_agent):
    """The page posts deltas without waiting for acks and the frame applies
    them in order, so a cut while another is in flight is diffed against
    THAT one's reading (sim seed 127: a node an in-flight delta added, then
    deleted on disk, must still get its delete)."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    clone = harness.clones / "alpha"

    def write_rows(names):
        rows = [{"udfName": n, "x": 0, "y": 400 * i} for i, n in enumerate(names)]
        (clone / "canvas.toml").write_text(
            rtoml.dumps({"type": "canvas", "canvas": {"nodes": rows, "edges": []}}))

    write_rows(["a", "b"])
    first = m.cut_delta(full=True)
    m.ack_delta(first["rev"], True)
    (clone / "c.py").write_text("c\n")
    write_rows(["a", "b", "c"])
    added = m.cut_delta(full=False)          # in flight: upserts c
    assert any(o["op"] == "upsert" and o["name"] == "c" for o in added["ops"]), added
    (clone / "c.py").unlink()
    write_rows(["a", "b"])
    after = m.cut_delta(full=False)          # cut before `added` is acked
    assert after["base_rev"] == added["rev"]
    assert {"op": "delete", "name": "c"} in after["ops"], after


def test_a_source_file_deleted_on_disk_drops_its_node_from_the_frame(harness, tmp_path,
                                                                     monkeypatch, fake_agent):
    """A session `rm`s a node's file and leaves canvas.toml alone. Disk's
    nodes are its files, the push publishes the canvas without it, and the
    body channel answers a post for it `gone` — so the next delta deletes it
    from the frame, edges with it, at once: kept out of the delta, the embed
    showed it (its pane stuck on "Saving c.py…") until a reload. A node not
    pushed yet has no push to drop its row first, so this is its only way out."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    clone = harness.clones / "alpha"
    (clone / "c.py").write_text("c\n")
    rows = [{"udfName": n, "x": 0, "y": 400 * i} for i, n in enumerate(["a", "b", "c"])]
    (clone / "canvas.toml").write_text(rtoml.dumps(
        {"type": "canvas", "canvas": {"nodes": rows, "edges": [["a", "c"], ["a", "b"]]}}))
    first = m.cut_delta(full=True)
    assert any(o["op"] == "upsert" and o["name"] == "c" for o in first["ops"]), first
    m.ack_delta(first["rev"], True)
    (clone / "c.py").unlink()
    cut = m.cut_delta(full=False)
    assert cut["ops"] == [{"op": "delete", "name": "c", "reason": "file_deleted", "file": "c.py"},
                          {"op": "edges", "set": [["a", "b"]]}], cut
    m.ack_delta(cut["rev"], True)
    assert m.cut_delta(full=False)["ops"] == []      # settled: nothing re-sent
    # …while a node the frame just added, its row in before its first body
    # created the file, is left alone.
    m._fileless = {"d"}
    (clone / "canvas.toml").write_text(rtoml.dumps({"type": "canvas", "canvas": {
        "nodes": rows + [{"udfName": "d", "x": 0, "y": 1600}], "edges": [["a", "b"]]}}))
    m._embed_view = {**m._embed_view, "nodes": {**m._embed_view["nodes"],
                                                "d": {"udfName": "d", "x": 0, "y": 1600}}}
    assert m.cut_delta(full=False)["ops"] == []


def test_an_empty_cut_behind_an_unacked_delta_keeps_the_view_for_its_ack(harness, tmp_path,
                                                                         monkeypatch, fake_agent):
    """Disk moves with nothing to post (a toml rewrite the diff cannot see)
    while a delta is still in flight. Adopted there, the view moved past
    the delta, its ack read as stale and its `skipped` was lost — so the
    frame's next snapshot, still showing its old title, was written over the
    session's (sim seed 1565). The view waits for the ack instead."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    clone = harness.clones / "alpha"

    def write_rows(title, tail=""):
        rows = [{"udfName": "a", "x": 0, "y": 0}, {"udfName": "b", "x": 0, "y": 400, "title": title}]
        (clone / "canvas.toml").write_text(
            rtoml.dumps({"type": "canvas", "canvas": {"nodes": rows, "edges": []}}) + tail)

    write_rows("old")
    first = m.cut_delta(full=True)
    m.ack_delta(first["rev"], True)
    write_rows("new")
    retitle = m.cut_delta(full=False)                  # in flight
    assert [(o["op"], o["name"]) for o in retitle["ops"]] == [("upsert", "b")], retitle
    write_rows("new", tail="\n# reformatted\n")
    empty = m.cut_delta(full=False)
    assert empty["ops"] == [] and empty["rev"] > retitle["rev"]
    assert m._view_rev == first["rev"]                  # not adopted past the retitle
    rev_before = m.disk_rev
    acked = m.ack_delta(retitle["rev"], True, skipped=["b"])
    assert not acked.get("stale"), acked
    assert m._embed_view["nodes"]["b"]["title"] == "old"   # what the frame still shows
    assert m.disk_rev > rev_before                      # the deferred cut is asked again
    again = m.cut_delta(full=False)                     # …and re-sends the title
    assert any(o["op"] == "upsert" and o["name"] == "b" and o["row"]["title"] == "new"
               for o in again["ops"]), again
    m.ack_delta(again["rev"], True)
    # Nothing skipped: the deferred cut's follow-up catches the view up to
    # disk, so disk_to_embed does not sit on "pending" until disk moves.
    write_rows("newer")
    third = m.cut_delta(full=False)
    write_rows("newer", tail="\n# again\n")
    assert m.cut_delta(full=False)["ops"] == []
    m.ack_delta(third["rev"], True)
    final = m.cut_delta(full=False)
    assert final["ops"] == [] and m._view_rev == m.disk_rev == final["rev"]


def test_a_deleted_files_bare_row_leaves_the_clone_at_the_push(harness, tmp_path, monkeypatch,
                                                                fake_agent):
    """A node never pushed whose file a session deleted: the push already
    left it out of the server's copy; the clone's own toml drops the bare
    row too, since this manager SAW the file — while a row written ahead of
    its file (never seen) and a row whose file is there under a non-node
    name (`_x.py`) both stay."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    clone = harness.clones / "alpha"
    (clone / "c.py").write_text("c\n")
    (clone / "_x.py").write_text("x\n")
    rows = [{"udfName": n, "x": 0, "y": 400 * i} for i, n in enumerate(["a", "b", "c", "_x"])]
    (clone / "canvas.toml").write_text(rtoml.dumps({"type": "canvas", "canvas": {"nodes": rows}}))
    m.ack_delta(m.cut_delta(full=True)["rev"], True)        # c.py seen
    (clone / "c.py").unlink()
    rows.append({"udfName": "early", "x": 0, "y": 2000})      # its file not written yet
    (clone / "canvas.toml").write_text(rtoml.dumps({"type": "canvas", "canvas": {"nodes": rows}}))
    with m._flight_lock:
        m._push()
    assert [r["udfName"] for r in _rows(str(clone))] == ["a", "b", "_x", "early"]


def test_a_fileless_node_whose_file_lands_another_way_still_gets_its_delete(
        harness, tmp_path, monkeypatch, fake_agent):
    """`_fileless` (a frame node owed its first body) must not outlive the
    file landing: one written by a session, not the body channel, would
    otherwise keep the name "pending" for good, and a later `rm` of it would
    never reach the frame (Cursor Bugbot on #2292)."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    clone = harness.clones / "alpha"
    rows = [{"udfName": n, "x": 0, "y": 400 * i} for i, n in enumerate(["a", "b", "d"])]
    (clone / "canvas.toml").write_text(rtoml.dumps({"type": "canvas", "canvas": {"nodes": rows}}))
    m._fileless = {"d"}                                   # the frame's new node, row first
    first = m.cut_delta(full=True)
    m.ack_delta(first["rev"], True)
    m._embed_view["nodes"]["d"] = {"udfName": "d", "x": 0, "y": 800}
    (clone / "d.py").write_text("d\n")                   # landed — not via a body post
    landed = m.cut_delta(full=False)
    assert "d" not in m._fileless
    m.ack_delta(landed["rev"], True)
    (clone / "d.py").unlink()
    assert {"op": "delete", "name": "d", "reason": "file_deleted", "file": "d.py"} in \
        m.cut_delta(full=False)["ops"]


def test_a_body_for_a_deleted_file_is_kept_in_the_trash(harness, tmp_path, monkeypatch,
                                                        fake_agent):
    """The user typed into a node whose file a session deleted: never
    written back as the file (that would undo the deletion), but kept in the
    trash, path in the ack. Retries reuse ONE trash folder, so a backoff
    loop never prunes real recovery points."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    clone = harness.clones / "alpha"
    base = canvas_snapshot.body_hash("b1\n")
    (clone / "b.py").unlink()
    first = m.apply_body("b", "b.py", base, "b1 plus my edit\n")
    assert first["code"] == "gone" and not (clone / "b.py").exists()
    kept = first["kept"]
    assert open(kept).read() == "b1 plus my edit\n"
    assert m.apply_body("b", "b.py", base, "b1 plus my edit\n")["kept"] == kept
    again = m.apply_body("b", "b.py", base, "b1 plus more\n")["kept"]
    assert again == kept and open(kept).read() == "b1 plus more\n"
    assert not (clone / "b.py").exists()


def test_quit_releases_every_lease_within_the_budget(harness, tmp_path, monkeypatch, fake_agent):
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    m._lease_mine = {"owner": m._lease_owner, "lease_until": "z"}
    m._remote = {"id": "c1", "revision": 1, "udfs": {}}
    calls = []

    def slow(self, action, collection_id, timeout=0):
        calls.append((action, timeout))
        time.sleep(5)
        return {"ok": True}

    monkeypatch.setattr(canvases_mod._SyncManager, "_run_lease_shim", slow)
    started = time.time()
    canvases_mod.shutdown(latch=False)
    assert calls == [("release", canvases_mod.LEASE_RELEASE_QUIT_S)]
    assert time.time() - started < canvases_mod.LEASE_RELEASE_QUIT_S + canvases_mod.STOP_JOIN_S


def test_a_lost_post_push_probe_never_adopts_a_newer_revision_as_the_base(
        harness, tmp_path, monkeypatch, fake_agent):
    """After a push whose post-push probe failed (`_remote` None, the base
    files and base_revision describe what WE pushed), a live revision past it
    is a server move to merge — not a first-look baseline, which would
    If-Match the newer revision with the older files and skip the merge."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    with m._op_lock:
        m._rotate_remote(None)               # the post-push probe failed
    assert m._base_revision == 1
    shims.set_remote_files({**_BASE_FILES, "b.py": "b-someone-else\n"})
    shims.set_manifest("t2", revision=3)
    _poll(m)
    assert (harness.clones / "alpha" / "b.py").read_text() == "b-someone-else\n"
    assert m._base_revision == 3 and m.merge_seq == 1
    # Same bytes on the server: a rebaseline, still never a blind adopt.
    with m._op_lock:
        m._rotate_remote(None)
    shims.set_manifest("t3", revision=4)
    _poll(m)
    assert m._base_revision == 4 and m.merge_seq == 1
    assert "server moved, same bytes, rebaselined" in _actions(harness)


def test_a_rolled_back_pre_push_merge_is_not_reported_as_merged(
        harness, tmp_path, monkeypatch, fake_agent):
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    (harness.clones / "alpha" / "a.py").write_text("a-local\n")
    shims.set_remote_files({**_BASE_FILES, "b.py": "b2\n"})
    shims.set_manifest("t2", revision=2)
    harness.set_scenario({"pull_files": _BASE_FILES, "validate_fail": True})
    m.hook_post("s1")
    with m._flight_lock:
        m._push()
    assert (harness.clones / "alpha" / "b.py").read_text() == "b1\n"  # rolled back
    assert "pull rollback" in _actions(harness)
    assert "server merged" not in _actions(harness)
    assert m._last_merge is None
    assert "merged into this folder" not in (m.hook_post("s1").get("context") or "")


def test_the_move_key_of_a_recreated_canvas_differs():
    key = canvases_mod._SyncManager._move_key
    assert key({"id": "c1", "revision": 1, "udfs": {}}) != key({"id": "c2", "revision": 1,
                                                                "udfs": {}})
    assert key({"id": "c1", "revision": 1, "udfs": {}}) == key({"id": "c1", "revision": 1,
                                                                "udfs": {"x": {}}})


@pytest.mark.skipif(os.name == "nt", reason="POSIX permission bits")
def test_the_sync_journal_is_owner_only_and_rotates(tmp_path):
    path = tmp_path / ".sync" / "alpha.log"
    log = canvas_sync_state.SyncLog("unstable/alpha", lambda: None, path=str(path),
                                    rotate_bytes=200)
    path.parent.mkdir(parents=True)
    path.write_text("")
    os.chmod(path, 0o644)                    # a journal from before the rule
    log.add("watcher", "x", detail="y" * 150)
    assert (os.stat(path).st_mode & 0o777) == 0o600
    log.add("watcher", "x", detail="z" * 150)  # rotates: the old one is now .log.1
    assert (path.parent / "alpha.log.1").exists()
    assert (os.stat(path.parent / "alpha.log.1").st_mode & 0o777) == 0o600
    assert (os.stat(path).st_mode & 0o777) == 0o600
    assert json.loads(path.read_text().splitlines()[-1])["detail"] == "z" * 150


def test_journals_from_before_the_owner_only_rule_are_narrowed(tmp_path):
    """A wide journal already at the rotation threshold rotates out narrowed
    (the rename comes before the open that fchmods), and a wide `.log.1`
    left by an earlier version is narrowed by the first write."""
    path = tmp_path / ".sync" / "alpha.log"
    path.parent.mkdir(parents=True)
    old = path.parent / "alpha.log.1"
    old.write_text("rotated before the rule\n")
    os.chmod(old, 0o644)
    path.write_text("x" * 50)
    os.chmod(path, 0o644)
    log = canvas_sync_state.SyncLog("unstable/alpha", lambda: None, path=str(path),
                                    rotate_bytes=1000)
    log.add("watcher", "x")                  # no rotation: the old .log.1 stays
    assert old.read_text() == "rotated before the rule\n"
    assert (os.stat(old).st_mode & 0o777) == 0o600
    path.write_text("y" * 1000)              # at the threshold, and wide
    os.chmod(path, 0o644)
    log.add("watcher", "x")
    assert old.read_text() == "y" * 1000
    assert (os.stat(old).st_mode & 0o777) == 0o600
    assert (os.stat(path).st_mode & 0o777) == 0o600


# -- idle stop (owner 2026-11-12: free the resources of a canvas nobody has open) --

_EVENTS_URL = "ws://127.0.0.1:1777/api/canvases/sync/events?env=unstable&name=alpha"
_ORIGIN = {"origin": "http://127.0.0.1:1777"}


def _gone(m) -> bool:
    return (canvases_mod._syncs.get((ENV, "alpha")) is not m
            and not m.thread.is_alive())


def _record_lease(monkeypatch, m):
    calls = []
    monkeypatch.setattr(canvases_mod._SyncManager, "_run_lease_shim",
                        lambda self, action, cid, timeout=0: calls.append(action) or {"ok": True})
    m._lease_mine = {"owner": m._lease_owner, "lease_until": "z"}
    return calls


def test_the_last_page_socket_closing_arms_the_idle_stop_and_a_reopen_disarms_it(
        harness, tmp_path, monkeypatch, fake_agent):
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    client = _ws_client(harness)
    with client.websocket_connect(_EVENTS_URL, headers=_ORIGIN) as ws:
        ws.receive_json()
        assert m._idle_check("") is False and m._idle_stop_at is None
        assert _state(harness)["idle_stop_at"] is None
    closed = time.time()
    assert m._idle_check("") is False
    assert abs(m._idle_stop_at - (closed + canvases_mod.IDLE_STOP_S)) < 2
    assert _state(harness)["idle_stop_at"] == m._idle_stop_at
    with client.websocket_connect(_EVENTS_URL, headers=_ORIGIN) as ws:
        ws.receive_json()
        assert m._idle_check("") is False and m._idle_stop_at is None
    assert canvases_mod._syncs.get((ENV, "alpha")) is m


def test_an_idle_clean_canvas_stops_releases_its_lease_and_is_forgotten(
        harness, tmp_path, monkeypatch, fake_agent):
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    lease = _record_lease(monkeypatch, m)
    monkeypatch.setattr(canvases_mod, "IDLE_STOP_S", 0.0)
    m._dirty_since = None
    m._fingerprint = m._take_fingerprint()
    m._tick()
    assert _wait_for(lambda: _gone(m)), _actions(harness)
    assert _wait_for(lambda: lease == ["release"]), lease  # stop() joins, then releases
    assert not _push_argvs(harness)
    log = [json.loads(line) for line in
           (harness.root / ".sync" / "alpha.log").read_text().splitlines()]
    stop = [e for e in log if e["action"] == "idle stop"]
    assert stop and stop[-1]["leg"] == "server_to_disk" and "nothing to publish" in stop[-1]["detail"]
    s = _state(harness)
    assert s["watching"] is False
    # A session's push now gets the no-watcher refusal (the interception
    # turns it into "open this canvas"), not a crash.
    res = harness.client.post("/api/canvases/sync/push", json={"env": ENV, "name": "alpha"},
                              headers=GUARD)
    assert res.status_code == 409 and res.json()["code"] == "no_watcher"


def test_an_idle_dirty_canvas_publishes_once_then_stops(harness, tmp_path, monkeypatch,
                                                       fake_agent):
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    monkeypatch.setattr(canvases_mod, "IDLE_STOP_S", 0.0)
    (harness.clones / "alpha" / "a.py").write_text("a-unpublished\n")
    m._dirty_since = time.time()
    m._tick()
    assert _wait_for(lambda: _gone(m))
    assert len(_push_argvs(harness)) == 1
    assert any("pushed" in e["detail"] for e in m._log.since(0)["events"]
               if e["action"] == "idle stop")


def test_an_idle_stop_waits_out_a_live_run(harness, tmp_path, monkeypatch, fake_agent):
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    monkeypatch.setattr(canvases_mod, "IDLE_STOP_S", 0.0)
    fake_agent.live = "run-9"
    m.agent_run_id(fresh=True)
    m._tick()
    m._tick()
    assert canvases_mod._syncs.get((ENV, "alpha")) is m and not m.stop_event.is_set()
    assert _actions(harness).count("idle stop deferred") == 1
    fake_agent.live = ""
    m.agent_run_id(fresh=True)
    m._tick()
    assert _wait_for(lambda: _gone(m))


def test_reopening_an_idle_stopped_canvas_reloads_its_base_and_leases_again(
        harness, tmp_path, monkeypatch, fake_agent):
    shims, m = _revision_clone(harness, tmp_path, monkeypatch, revision=4)
    _poll(m)
    monkeypatch.setattr(canvases_mod, "IDLE_STOP_S", 0.0)
    m._dirty_since = None
    m._fingerprint = m._take_fingerprint()
    m._tick()
    assert _wait_for(lambda: _gone(m))
    monkeypatch.setattr(canvases_mod, "IDLE_STOP_S", 60.0)
    again = _start(harness)
    assert again is not m and again.watcher_epoch != m.watcher_epoch
    assert again._base_revision == 4 and (again._remote or {}).get("id") == "c1"
    assert again._base_files == m._base_files
    acquired = []
    monkeypatch.setattr(canvases_mod._SyncManager, "_run_lease_shim",
                        lambda self, action, cid, timeout=0: acquired.append((action, cid))
                        or {"ok": True, "owner": self._lease_owner, "lease_until": "z"})
    again._lease_tick()
    assert acquired == [("acquire", "c1")] and again._lease_mine is not None
    # The frame's hello gets a full state from the new watcher.
    assert harness.client.get("/api/canvases/delta?env=unstable&name=alpha&full=1").json()["full"]


def test_a_first_look_at_a_recreated_canvas_on_the_same_revision_is_a_move(
        harness, tmp_path, monkeypatch, fake_agent):
    """No manifest baseline (the post-push probe failed) and the canvas was
    deleted and re-created: the live one sits at the base's revision under a
    new id. A move to merge, never a baseline to adopt (its revision as the
    If-Match would replace the new canvas with this clone's files)."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    assert m._base_collection_id == "c1"      # from the saved manifest (an older base)
    with m._op_lock:
        m._rotate_remote(None)               # the post-push probe failed
        m._save_base()
    assert _sync_json(harness)["collection_id"] == "c1"   # kept without a manifest
    shims.set_remote_files({**_BASE_FILES, "b.py": "b-recreated\n"})
    shims.set_manifest("t2", revision=1, id="c2")
    _poll(m)
    assert (harness.clones / "alpha" / "b.py").read_text() == "b-recreated\n"
    assert m.merge_seq == 1 and m._base_collection_id == "c2"


def test_a_cut_behind_an_unacked_delta_keeps_the_edges_of_a_skipped_node(
        harness, tmp_path, monkeypatch, fake_agent):
    """The frame skipped `b` in an acked delta (it kept its own b, and the
    a-b edge with it) while a later delta was in flight: a cut diffed against
    that in-flight view must still carry the edge removal the frame never
    took, or the frame keeps the edge and its next snapshot writes it back."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    clone = harness.clones / "alpha"

    def write(xa, edges):
        rows = [{"udfName": "a", "x": xa, "y": 0}, {"udfName": "b", "x": 0, "y": 400}]
        (clone / "canvas.toml").write_text(
            rtoml.dumps({"type": "canvas", "canvas": {"nodes": rows, "edges": edges}}))

    write(0, [["a", "b"]])
    first = m.cut_delta(full=True)
    m.ack_delta(first["rev"], True)
    write(0, [])
    one = m.cut_delta(full=False)            # removes the edge
    assert {"op": "edges", "set": []} in one["ops"], one
    write(50, [])
    two = m.cut_delta(full=False)            # in flight, diffed against `one`
    assert two["base_rev"] == one["rev"]
    m.ack_delta(one["rev"], True, skipped=["b"])
    write(600, [])
    three = m.cut_delta(full=False)          # cut before `two` is acked
    assert three["base_rev"] == two["rev"]
    assert {"op": "edges", "set": []} in three["ops"], three


def test_a_stop_overtaken_by_the_sessions_next_turn_does_not_publish(
        harness, tmp_path, monkeypatch, fake_agent):
    """The Stop route runs `turn_end` on a thread: when the same session has
    called a tool since its Stop (its next turn is under way), the stale
    turn end neither merges nor publishes; the next turn's Stop does."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    fake_agent.live = "run-1"
    m.agent_run_id(fresh=True)
    m._lease_next_at = time.time() + 3600
    m.tool_hook("s1")
    at_stop = m._tool_hooks["s1"]
    (harness.clones / "alpha" / "a.py").write_text("a-half-done\n")
    m.tool_hook("s2")                        # another session: no bearing on s1's turn
    m.tool_hook("s1")                        # s1's next turn calls a tool
    assert m.turn_end("s1", at_stop) == "superseded"
    assert not _push_argvs(harness)
    assert "a newer turn started in this folder" in m._log.since(0)["events"][-1]["detail"]
    # Overtaken mid-push (the pre-push probe is the window): the freeze stands down.
    at_stop = m._tool_hooks["s1"]
    probe = m._probe_remote

    def probe_then_next_turn():
        m.tool_hook("s1")
        return probe()

    monkeypatch.setattr(m, "_probe_remote", probe_then_next_turn)
    assert m.turn_end("s1", at_stop) == "superseded"
    assert not _push_argvs(harness)
    monkeypatch.setattr(m, "_probe_remote", probe)
    # The next turn has begun but called no tool yet (its first may be a Bash
    # that writes the folder and reports only when done): the "start" hook
    # alone overtakes the Stop, through the route as the session sends it.
    at_stop = m._tool_hooks["s1"]
    assert harness.client.post(
        "/api/canvases/agent/hook", headers=GUARD,
        json={"event": "start", "session_id": "s1",
              "cwd": str(harness.clones / "alpha")}).json() == {}
    assert m.turn_end("s1", at_stop) == "superseded"
    assert not _push_argvs(harness)
    assert m.turn_end("s1", m._tool_hooks["s1"]) == "pushed"
    assert len(_push_argvs(harness)) == 1


def test_a_stop_while_another_sessions_turn_is_open_does_not_publish(
        harness, tmp_path, monkeypatch, fake_agent):
    """Two agents in one clone. A's Stop arrives while B is mid-turn: B's
    change set may be half-done (a file without its row), and publishing it
    reconciles default rows for B's files at the canvas's edge. Neither
    merge nor push; B's own Stop publishes — its own run still reading open
    when its Stop lands must not hold it."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    fake_agent.live = "run-b"
    m.agent_run_id(fresh=True)
    m._lease_next_at = time.time() + 3600
    runs = [{"run_id": "run-b", "backend": "claude", "sessions": {"sess-b"}},
            {"run_id": "run-a", "backend": "claude", "sessions": {"sess-a", "sess-a0"}}]
    fake_agent._live_runs_in = lambda folder: iter(list(runs))
    m.tool_hook("sess-a")
    m.tool_hook("sess-b")
    (harness.clones / "alpha" / "fresh.py").write_text("B's new node, row not written yet\n")
    assert m.turn_end("sess-a", m._tool_hooks["sess-a"]) == "held"
    assert not _push_argvs(harness)
    last = m._log.since(0)["events"][-1]
    assert last["action"] == "turn end" and not last["ok"]
    assert "another session's turn is still open" in last["detail"]
    toml = (harness.clones / "alpha" / "canvas.toml").read_text()
    assert "fresh" not in toml, "no row was reconciled for B's file"
    # B ends its turn: A's run is gone, B's own still reads open at its Stop.
    runs[:] = [runs[0]]
    assert m.turn_end("sess-b", m._tool_hooks["sess-b"]) == "pushed"
    assert len(_push_argvs(harness)) == 1


def _two_sessions(harness, tmp_path, monkeypatch, fake_agent):
    """A clone with sessions A and B both mid-turn (B's run is the live one
    the watcher sees), and a file of B's with no row yet."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    fake_agent.live = "run-b"
    m.agent_run_id(fresh=True)
    m._lease_next_at = time.time() + 3600
    runs = [{"run_id": "run-b", "backend": "claude", "sessions": {"sess-b"}},
            {"run_id": "run-a", "backend": "claude", "sessions": {"sess-a"}}]
    fake_agent._live_runs_in = lambda folder: iter(list(runs))
    m.tool_hook("sess-a")
    m.tool_hook("sess-b")
    (harness.clones / "alpha" / "fresh.py").write_text("B's new node, row not written yet\n")
    return m, runs


def test_a_held_turn_end_publishes_anyway_once_the_hold_is_too_old(
        harness, tmp_path, monkeypatch, fake_agent):
    """The hold is capped: turns that keep overlapping, or one that never
    reads as ended, must not keep the folder unpublished for good. Under
    TURN_END_HOLD_MAX_S a turn end holds (and the strip says why, offering
    Publish now); past it the next turn end publishes, and the push clears
    the hold."""
    m, runs = _two_sessions(harness, tmp_path, monkeypatch, fake_agent)
    assert m.turn_end("sess-a", m._tool_hooks["sess-a"]) == "held"
    m._tick()                                # notes the dirty clone, as every second
    leg = m.sync_state()["legs"]["disk_to_server"]
    assert leg["state"] == "pending" and leg["waiting_on_session"] is True, leg
    assert "another Claude session" in leg["reason"] and "publishing anyway in" in leg["reason"]
    # A second Stop under the cap holds too, and does not restart the clock.
    since = m._publish_held["since"]
    assert m.turn_end("sess-a", m._tool_hooks["sess-a"]) == "held"
    assert m._publish_held["since"] == since
    assert not _push_argvs(harness)
    m._publish_held["since"] -= canvases_mod.TURN_END_HOLD_MAX_S + 1
    assert m.turn_end("sess-a", m._tool_hooks["sess-a"]) == "pushed"
    assert len(_push_argvs(harness)) == 1
    assert m._publish_held is None
    assert any("publishing although another session's turn is still open" in (e["detail"] or "")
               for e in m._log.since(0)["events"])


def test_the_watcher_publishes_a_hold_past_the_cap_with_no_further_stop(
        harness, tmp_path, monkeypatch, fake_agent):
    """No turn end comes after the cap runs out (B's turn goes on): the
    watcher's debounce publishes, although a run is live."""
    m, runs = _two_sessions(harness, tmp_path, monkeypatch, fake_agent)
    assert m.turn_end("sess-a", m._tool_hooks["sess-a"]) == "held"
    m._tick()                                # notes the dirty clone
    m._dirty_since = time.time() - canvases_mod.DEBOUNCE_S - 1
    m._tick()
    assert not _push_argvs(harness), "under the cap, a live run still holds the debounce"
    m._publish_held["since"] -= canvases_mod.TURN_END_HOLD_MAX_S + 1
    m._tick()
    assert len(_push_argvs(harness)) == 1
    assert m._publish_held is None


def test_a_turn_that_starts_after_the_check_still_holds_the_publish(
        harness, tmp_path, monkeypatch, fake_agent):
    """B's turn opens after A's turn end checked (during the merge download
    or the pre-push probe): the fence at the push's freeze re-checks other
    sessions, so B's half-done files are not published."""
    m, runs = _two_sessions(harness, tmp_path, monkeypatch, fake_agent)
    calls = {"n": 0}

    def opens_late(folder):
        calls["n"] += 1
        return iter([] if calls["n"] == 1 else list(runs))

    fake_agent._live_runs_in = opens_late
    assert m.turn_end("sess-a", m._tool_hooks["sess-a"]) == "held"
    assert calls["n"] >= 2
    assert not _push_argvs(harness)
    assert m._publish_held is not None
    toml = (harness.clones / "alpha" / "canvas.toml").read_text()
    assert "fresh" not in toml


def test_a_turn_end_publishes_when_the_other_turns_cannot_be_told_apart(
        harness, tmp_path, monkeypatch, fake_agent):
    """Fail open: a lookup that raises, a run naming no session, or a Stop
    naming none publishes exactly as before the cross-session hold."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    m._lease_next_at = time.time() + 3600
    clone = harness.clones / "alpha"

    def broken(folder):
        raise OSError("runs dir unreadable")
        yield  # pragma: no cover — a generator, as the real one is

    fake_agent._live_runs_in = broken
    (clone / "a.py").write_text("a2\n")
    assert m.turn_end("sess-a", None) == "pushed"
    fake_agent._live_runs_in = lambda folder: iter(
        [{"run_id": "run-x", "backend": "claude", "sessions": set()}])
    (clone / "a.py").write_text("a3\n")
    assert m.turn_end("sess-a", None) == "pushed"
    fake_agent._live_runs_in = lambda folder: iter(
        [{"run_id": "run-b", "backend": "claude", "sessions": {"sess-b"}}])
    (clone / "a.py").write_text("a4\n")
    assert m.turn_end("", None) == "pushed"
    assert len(_push_argvs(harness)) == 3


def test_a_frame_that_keeps_skipping_with_no_edit_of_its_own_is_flagged_once(
        harness, tmp_path, monkeypatch, fake_agent):
    """The workbench acks delta after delta with the same names skipped
    ("kept its own newer change") and never posts that change: after
    EMBED_SKIP_STREAK_ACKS such acks the disk→canvas leg reads held with
    the names, the log says so once, and `embed_heal_seq` moves once so the
    page sends a full state. A delta it takes in full ends the streak."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    clone = harness.clones / "alpha"

    def write_rows(title):
        rows = [{"udfName": "a", "x": 0, "y": 0}, {"udfName": "b", "x": 0, "y": 400, "title": title}]
        (clone / "canvas.toml").write_text(
            rtoml.dumps({"type": "canvas", "canvas": {"nodes": rows, "edges": []}}))

    write_rows("t0")
    first = m.cut_delta(full=True)
    m.ack_delta(first["rev"], True)
    assert m.sync_state()["embed_skipping"] is None and m.sync_state()["embed_heal_seq"] == 0
    for i in range(1, canvases_mod.EMBED_SKIP_STREAK_ACKS + 2):
        write_rows(f"t{i}")
        cut = m.cut_delta(full=False)
        assert any(o.get("name") == "b" for o in cut["ops"]), cut
        m.ack_delta(cut["rev"], True, skipped=["b"])
        state = m.sync_state()
        if i < canvases_mod.EMBED_SKIP_STREAK_ACKS:
            assert state["embed_skipping"] is None, (i, state)
    assert state["embed_skipping"]["names"] == ["b"]
    assert state["embed_heal_seq"] == 1                  # once, not per ack
    leg = state["legs"]["disk_to_embed"]
    assert leg["state"] == "held" and "b" in leg["reason"], leg
    held = [e for e in m._log.since(0)["events"] if e["action"] == "workbench holding back"]
    assert len(held) == 1 and held[0]["detail"].startswith("b:"), held
    # The frame takes the next change in full: caught up, logged, leg clear.
    write_rows("taken")
    cut = m.cut_delta(full=False)
    m.ack_delta(cut["rev"], True)
    state = m.sync_state()
    assert state["embed_skipping"] is None
    assert state["legs"]["disk_to_embed"]["state"] != "held"
    assert [e["action"] for e in m._log.since(0)["events"]].count("workbench caught up") == 1
    # The time half: one skip, then quiet past EMBED_SKIP_STREAK_S.
    write_rows("late")
    cut = m.cut_delta(full=False)
    m.ack_delta(cut["rev"], True, skipped=["b"])
    assert m.sync_state()["embed_skipping"] is None
    m._skip_streak["since"] -= canvases_mod.EMBED_SKIP_STREAK_S + 1
    m._tick()
    assert m.sync_state()["embed_skipping"]["names"] == ["b"]
    assert m.sync_state()["embed_heal_seq"] == 2


def test_a_heal_the_frame_takes_in_full_settles_the_skips_with_no_disk_move(
        harness, tmp_path, monkeypatch, fake_agent):
    """The heal is the page's full cut on `embed_heal_seq`, with nothing new
    on disk. Skip holds are stamped with the rev they were skipped at and
    drop only on a LATER rev, so the heal must come at a newer rev: taken in
    full, it ends the streak and the holds, and the leg clears."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    clone = harness.clones / "alpha"

    def write_rows(title):
        rows = [{"udfName": "a", "x": 0, "y": 0}, {"udfName": "b", "x": 0, "y": 400, "title": title}]
        (clone / "canvas.toml").write_text(
            rtoml.dumps({"type": "canvas", "canvas": {"nodes": rows, "edges": []}}))

    write_rows("t0")
    first = m.cut_delta(full=True)
    m.ack_delta(first["rev"], True)
    for i in range(1, canvases_mod.EMBED_SKIP_STREAK_ACKS + 1):
        write_rows(f"t{i}")
        cut = m.cut_delta(full=False)
        m.ack_delta(cut["rev"], True, skipped=["b"])
    assert m.sync_state()["embed_heal_seq"] == 1
    # The page answers the heal with a full cut; disk has not moved.
    heal = m.cut_delta(full=True)
    assert heal["rev"] > max(m._skip_hold.values()), (heal["rev"], m._skip_hold)
    assert any(o.get("name") == "b" for o in heal["ops"]), heal
    m.ack_delta(heal["rev"], True)
    state = m.sync_state()
    assert m._skip_hold == {}
    assert state["embed_skipping"] is None
    assert state["legs"]["disk_to_embed"]["state"] != "held"
    # Nothing left to re-send: the next cut is empty.
    assert m.cut_delta(full=False)["ops"] == []


def test_a_stop_overtaken_during_the_merge_download_applies_nothing(
        harness, tmp_path, monkeypatch, fake_agent):
    """The next turn starts while a stale turn end downloads the server's
    bundle: neither the held-move merge nor the pre-push merge lands in that
    turn's files, and nothing is published."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    fake_agent.live = "run-1"
    m.agent_run_id(fresh=True)
    m._lease_next_at = time.time() + 3600
    m.tool_hook("s1")
    fetch = m._fetch_bundle

    def fetch_then_next_turn(probe):
        m.tool_hook("s1")
        return fetch(probe)

    monkeypatch.setattr(m, "_fetch_bundle", fetch_then_next_turn)
    # The held move (merged at turn end, before any push).
    shims.set_remote_files({**_BASE_FILES, "b.py": "b2\n"})
    shims.set_manifest("t2", revision=2)
    _poll(m)
    assert m.server_stale is not None
    assert m.turn_end("s1", m._tool_hooks["s1"]) == "superseded"
    assert (harness.clones / "alpha" / "b.py").read_text() == "b1\n"
    assert m.server_stale is not None and m.merge_seq == 0
    assert not _push_argvs(harness)
    # The pre-push merge: a dirty clone, the server moved since the last poll.
    monkeypatch.setattr(m, "_fetch_bundle", fetch)
    fake_agent.live = ""
    m.agent_run_id(fresh=True)
    m._tick()
    assert m.server_stale is None and (harness.clones / "alpha" / "b.py").read_text() == "b2\n"
    (harness.clones / "alpha" / "a.py").write_text("a-local\n")
    m._dirty_since = time.time()
    shims.set_remote_files({**_BASE_FILES, "b.py": "b3\n"})
    shims.set_manifest("t3", revision=3)
    monkeypatch.setattr(m, "_fetch_bundle", fetch_then_next_turn)
    assert m.turn_end("s1", m._tool_hooks["s1"]) == "superseded"
    assert (harness.clones / "alpha" / "b.py").read_text() == "b2\n"
    assert not _push_argvs(harness)
    monkeypatch.setattr(m, "_fetch_bundle", fetch)
    assert m.turn_end("s1", m._tool_hooks["s1"]) == "pushed"
    assert (harness.clones / "alpha" / "b.py").read_text() == "b3\n"
    assert len(_push_argvs(harness)) == 1


def test_an_idle_stop_holds_the_push_for_another_lease_and_retries_before_stopping(
        harness, tmp_path, monkeypatch, fake_agent):
    """Another editor holds the lease: the idle stop does not publish over
    it. Unpublished edits remain, so it tries again IDLE_STOP_RETRIES times
    before it stops anyway (a reopen reads the clone as dirty)."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    monkeypatch.setattr(canvases_mod, "IDLE_STOP_S", 0.0)
    monkeypatch.setattr(canvases_mod, "IDLE_RETRY_S", 0.0)
    m._lease_next_at = time.time() + 3600
    m._lease_held_by = {"owner": "bob", "lease_until": "2999-01-01T00:00:00Z"}
    (harness.clones / "alpha" / "a.py").write_text("a-unpublished\n")
    m._dirty_since = time.time()
    for _ in range(canvases_mod.IDLE_STOP_RETRIES):
        m._tick()
        assert canvases_mod._syncs.get((ENV, "alpha")) is m and not m.stop_event.is_set()
    m._tick()
    assert _wait_for(lambda: _gone(m))
    assert not _push_argvs(harness)
    events = m._log.since(0)["events"]
    deferred = [e for e in events if e["action"] == "idle stop deferred"]
    assert len(deferred) == canvases_mod.IDLE_STOP_RETRIES
    assert "push held: checked out by bob" in deferred[0]["detail"]
    assert any("push held: checked out by bob" in e["detail"] for e in events
               if e["action"] == "idle stop")


def test_an_idle_stop_rereads_a_cached_no_run_answer(harness, tmp_path, monkeypatch, fake_agent):
    """The tick's live-run answer is cached (AGENT_LIVE_CACHE_S): a run that
    started since is read fresh before the stop, which waits it out."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    monkeypatch.setattr(canvases_mod, "IDLE_STOP_S", 0.0)
    monkeypatch.setattr(canvases_mod, "AGENT_LIVE_CACHE_S", 3600.0)
    fake_agent.live = ""
    assert m.agent_run_id(fresh=True) == ""
    fake_agent.live = "run-new"              # started after the cached scan
    assert m.agent_run_id() == ""
    assert m._idle_check("") is False
    assert not m.stop_event.is_set() and "idle stop deferred" in _actions(harness)


# -- a Claude session keeps the engine up, and starts it (owner 2026-11-12) --

def test_an_idle_stop_waits_out_an_open_session_between_turns(harness, tmp_path, monkeypatch,
                                                             fake_agent):
    """No page open and no turn in flight, but the session is still up: the
    watcher stays, and stops once the session is gone."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    monkeypatch.setattr(canvases_mod, "IDLE_STOP_S", 0.0)
    session = {"run_id": "run-7"}
    fake_agent._live_session_in = lambda folder: dict(session)
    m._tick()
    m._tick()
    assert canvases_mod._syncs.get((ENV, "alpha")) is m and not m.stop_event.is_set()
    deferred = [e for e in harness.client.get(
        "/api/canvases/sync/log", params={"env": ENV, "name": "alpha"},
        headers=GUARD).json()["events"] if e["action"] == "idle stop deferred"]
    assert len(deferred) == 1 and "session is open" in deferred[0]["detail"], deferred
    session["run_id"] = ""
    m._tick()
    assert _wait_for(lambda: _gone(m))


def test_a_session_hook_starts_the_watcher_of_a_canvas_no_page_has_open(
        harness, tmp_path, monkeypatch, fake_agent):
    """The idle stop ran (or the page was never opened): a session's hook in
    the clone starts the watcher again, and its Stop hook publishes the turn."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    monkeypatch.setattr(canvases_mod, "IDLE_STOP_S", 0.0)
    m._tick()
    assert _wait_for(lambda: _gone(m))
    monkeypatch.setattr(canvases_mod, "IDLE_STOP_S", 60.0)
    hook = lambda event: harness.client.post(  # noqa: E731
        "/api/canvases/agent/hook", headers=GUARD,
        json={"event": event, "session_id": "s1", "cwd": str(harness.clones / "alpha")})
    assert hook("start").json() == {}
    revived = canvases_mod._syncs.get((ENV, "alpha"))
    assert revived is not None and revived is not m
    assert "started for an agent session" in _actions(harness)
    (harness.clones / "alpha" / "a.py").write_text("a-from-claude\n")
    assert hook("stop").json() == {}
    assert _wait_for(lambda: revived.push_seq == 1), _actions(harness)


def test_a_hookless_backends_turn_starts_the_watcher_of_a_canvas_no_page_has_open(
        harness, tmp_path, monkeypatch, fake_agent):
    """Codex, Gemini and OpenCode send no hooks: agent.py tells the sync a
    turn begins (`session_turn_start`), which starts the watcher the same
    way; the tick publishes the folder once the run is over."""
    shims, m = _revision_clone(harness, tmp_path, monkeypatch)
    _poll(m)
    monkeypatch.setattr(canvases_mod, "IDLE_STOP_S", 0.0)
    m._tick()
    assert _wait_for(lambda: _gone(m))
    monkeypatch.setattr(canvases_mod, "IDLE_STOP_S", 60.0)
    assert canvases_mod.session_turn_start(str(tmp_path / "elsewhere"), "codex") is False
    assert canvases_mod._syncs.get((ENV, "alpha")) is None
    assert canvases_mod.session_turn_start(str(harness.clones / "alpha"), "codex") is True
    revived = canvases_mod._syncs.get((ENV, "alpha"))
    assert revived is not None and revived is not m
    assert "started for an agent session" in _actions(harness)
    assert canvases_mod.session_turn_start(str(harness.clones / "alpha"), "codex") is True
    assert canvases_mod._syncs.get((ENV, "alpha")) is revived   # the one already running


def test_a_session_hook_outside_a_clone_starts_nothing(harness, tmp_path, monkeypatch,
                                                       fake_agent):
    res = harness.client.post("/api/canvases/agent/hook", headers=GUARD, json={
        "event": "start", "session_id": "s1", "cwd": str(tmp_path / "elsewhere")})
    assert res.json() == {} and not canvases_mod._syncs
