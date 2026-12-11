"""The Windows half of the platform seam (`templates/shared/platutil.py`).

Two kinds of test live here:

* **Linux-side**: `_platform._mod.IS_WINDOWS` is flipped and `_win32_api`
  swapped for a fake with the same methods, so the logic above the syscalls
  (poll loops, retry budgets, the process-tree walk, flag choices) runs on any
  host.
* **Real Windows** (`windows_only`): the ctypes calls themselves, across real
  processes. These run in the `test-python-windows` CI job, which is the only
  place they can.
"""
import os
import subprocess
import sys
import textwrap
import threading
import time

import pytest

from fused_render import _platform

platutil = _platform._mod
windows_only = pytest.mark.skipif(sys.platform != "win32", reason="exercises real Win32 calls")


class FakeWin32:
    """Stands in for `platutil._Win32`: byte locks keyed by fd, a process table
    of `pid -> (parent pid, creation time)`."""

    def __init__(self, procs=None):
        self.locks = {}          # fd -> "x" | "s"
        self.other_holds = None  # "x" / "s": a lock held by some other handle
        self.procs = dict(procs or {})
        self.unopenable = set()
        self.exited = set()      # exited, but a handle is still held: opens fine
        self.terminated = []
        self.lock_calls = 0

    def lock(self, fd, exclusive):
        self.lock_calls += 1
        if self.other_holds == "x" or (self.other_holds == "s" and exclusive):
            return False
        self.locks[fd] = "x" if exclusive else "s"
        return True

    def unlock(self, fd):
        self.locks.pop(fd, None)

    def alive(self, pid):
        return pid in self.procs and pid not in self.exited

    def created_at(self, pid):
        if pid in self.unopenable or pid not in self.procs:
            return None
        return self.procs[pid][1]

    def snapshot(self):
        return [(pid, parent) for pid, (parent, _born) in self.procs.items()]

    def terminate(self, pid):
        if pid not in self.procs or pid in self.unopenable:
            return False
        self.terminated.append(pid)
        del self.procs[pid]
        return True


@pytest.fixture
def win(monkeypatch):
    fake = FakeWin32()
    monkeypatch.setattr(platutil, "IS_WINDOWS", True)
    monkeypatch.setattr(platutil, "_win32_api", fake)
    return fake


# ---- locks ------------------------------------------------------------------

def test_windows_flock_takes_and_releases_through_the_api(win):
    assert _platform.flock(7, blocking=False) is True
    assert win.locks == {7: "x"}
    _platform.funlock(7)
    assert win.locks == {}


def test_windows_flock_shared_is_a_real_shared_lock(win):
    win.other_holds = "s"
    assert _platform.flock(7, exclusive=False, blocking=False) is True
    assert win.locks == {7: "s"}
    assert _platform.flock(8, exclusive=True, blocking=False) is False


def test_windows_flock_nonblocking_reports_contention(win):
    win.other_holds = "x"
    assert _platform.flock(7, blocking=False) is False
    assert win.lock_calls == 1


def test_windows_flock_blocking_polls_until_released(win, monkeypatch):
    monkeypatch.setattr(platutil, "_WIN_LOCK_POLL_S", 0.001)
    win.other_holds = "x"
    slept = []

    def sleep(s):
        slept.append(s)
        if len(slept) == 3:
            win.other_holds = None

    monkeypatch.setattr(platutil.time, "sleep", sleep)
    assert _platform.flock(7) is True
    assert len(slept) == 3 and win.lock_calls == 4


def test_windows_flock_raises_a_real_error_instead_of_waiting_for_ever(win, monkeypatch):
    def broken(fd, exclusive):
        raise OSError(9, "bad handle")

    monkeypatch.setattr(win, "lock", broken)
    with pytest.raises(OSError):
        _platform.flock(7)


def test_windows_flock_accepts_a_file_object(win, tmp_path):
    with open(tmp_path / "l", "a", encoding="utf-8") as fh:
        assert _platform.flock(fh, blocking=False) is True
        assert list(win.locks) == [fh.fileno()]


def test_the_lock_byte_is_far_past_any_real_file():
    # Windows byte-range locks are mandatory: the byte must be one nobody reads.
    assert platutil._WIN_LOCK_OFFSET >= 2 ** 30


# ---- replace / rename -------------------------------------------------------

def test_replace_is_plain_os_replace_off_windows(tmp_path, monkeypatch):
    # "Off Windows" on any host: on a real Windows the retry loop below would
    # spin on the recording sleep for its whole budget.
    monkeypatch.setattr(platutil, "IS_WINDOWS", False)
    calls = []
    monkeypatch.setattr(platutil.time, "sleep", lambda s: calls.append(s))
    a, b = tmp_path / "a", tmp_path / "b"
    a.write_text("new", encoding="utf-8")
    b.write_text("old", encoding="utf-8")
    _platform.replace(str(a), str(b))
    assert b.read_text(encoding="utf-8") == "new" and not a.exists()

    def refuse(src, dst):
        raise PermissionError(13, "denied")

    monkeypatch.setattr(os, "replace", refuse)
    with pytest.raises(PermissionError):
        _platform.replace(str(b), str(a))
    assert calls == []  # no retry, no sleep: POSIX behaviour is os.replace's


@pytest.mark.parametrize("name, target", [("replace", "replace"), ("rename", "rename")])
def test_windows_replace_rides_out_a_sharing_violation(monkeypatch, name, target):
    monkeypatch.setattr(platutil, "IS_WINDOWS", True)
    monkeypatch.setattr(platutil.time, "sleep", lambda s: None)
    attempts = []

    def flaky(src, dst):
        attempts.append((src, dst))
        if len(attempts) < 4:
            raise PermissionError(13, "sharing violation")

    monkeypatch.setattr(os, target, flaky)
    getattr(_platform, name)("src", "dst")
    assert attempts == [("src", "dst")] * 4


def test_windows_replace_gives_up_after_the_timeout(monkeypatch):
    monkeypatch.setattr(platutil, "IS_WINDOWS", True)
    clock = [0.0]
    monkeypatch.setattr(platutil.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(platutil.time, "sleep", lambda s: clock.__setitem__(0, clock[0] + s))
    attempts = []

    def refuse(src, dst):
        attempts.append(1)
        raise PermissionError(13, "held for good")

    monkeypatch.setattr(os, "replace", refuse)
    with pytest.raises(PermissionError):
        _platform.replace("src", "dst", timeout=0.5)
    assert 2 < len(attempts) < 200
    assert 0.5 <= clock[0] < 1.0


def test_windows_replace_does_not_retry_other_errors(monkeypatch):
    monkeypatch.setattr(platutil, "IS_WINDOWS", True)
    monkeypatch.setattr(platutil.time, "sleep", lambda s: pytest.fail("slept"))
    attempts = []

    def missing(src, dst):
        attempts.append(1)
        raise FileNotFoundError(2, "no such file")

    monkeypatch.setattr(os, "replace", missing)
    with pytest.raises(FileNotFoundError):
        _platform.replace("src", "dst")
    assert attempts == [1]

    def exists(src, dst):
        raise FileExistsError(17, "exists")

    monkeypatch.setattr(os, "rename", exists)
    with pytest.raises(FileExistsError):  # a taken name is an answer, not a wait
        _platform.rename("src", "dst")


# ---- process tree -----------------------------------------------------------

def test_windows_kill_tree_kills_descendants_root_first(win):
    win.procs = {100: (1, 10), 101: (100, 11), 102: (101, 12), 103: (100, 13), 200: (1, 5)}
    assert _platform.kill_tree(100) is True
    assert win.terminated[0] == 100
    assert sorted(win.terminated) == [100, 101, 102, 103]
    assert 200 in win.procs


def test_windows_kill_tree_ignores_a_recycled_parent_pid(win):
    # 300 names 100 as its parent but is OLDER than 100: it was started by an
    # earlier process that had pid 100, and is nobody's business here.
    win.procs = {100: (1, 50), 300: (100, 20), 301: (300, 60), 101: (100, 51)}
    assert _platform.kill_tree(100) is True
    assert sorted(win.terminated) == [100, 101]


def test_windows_kill_tree_does_not_count_an_exited_root_whose_handle_is_held(win):
    """A `Popen` that was just waited on: the pid still opens, and for a
    moment `TerminateProcess` on it still says yes (the fake always does).
    That is not a kill, so the answer is False; what the exited launcher
    started is still reached."""
    win.procs = {100: (1, 10)}
    win.exited = {100}
    assert _platform.kill_tree(100) is False
    assert win.terminated == []
    win.procs = {100: (1, 10), 101: (100, 11)}
    assert _platform.kill_tree(100) is True
    assert win.terminated == [101]


def test_windows_kill_tree_on_a_dead_pid_kills_nothing(win):
    win.procs = {101: (100, 11)}  # 100 is gone; 101 still names it
    assert _platform.kill_tree(100) is False
    assert win.terminated == []


def test_windows_kill_tree_skips_what_it_may_not_open(win):
    win.procs = {100: (1, 10), 101: (100, 11), 102: (101, 12)}
    win.unopenable = {101}
    assert _platform.kill_tree(100) is True
    assert win.terminated == [100]


def test_windows_kill_tree_survives_a_parent_cycle(win):
    win.procs = {100: (101, 10), 101: (100, 11)}
    assert _platform.kill_tree(100) is True
    assert sorted(win.terminated) == [100, 101]


def test_windows_kill_tree_falls_back_to_taskkill(win, monkeypatch):
    def boom():
        raise OSError("no snapshot")

    monkeypatch.setattr(win, "snapshot", boom)
    win.procs = {100: (1, 10)}
    seen = {}

    def run(argv, **kw):
        seen["argv"], seen["kw"] = argv, kw
        return subprocess.CompletedProcess(argv, 0)

    monkeypatch.setattr(platutil.subprocess, "run", run)
    assert _platform.kill_tree(100) is True
    assert seen["argv"] == ["taskkill", "/T", "/F", "/PID", "100"]
    # taskkill is a console program: it must not flash a window either.
    assert seen["kw"]["creationflags"] == platutil.CREATE_NO_WINDOW


def test_windows_kill_group_is_the_tree_kill(win):
    win.procs = {100: (1, 10), 101: (100, 11)}
    assert _platform.kill_group(100, 2) is True
    assert sorted(win.terminated) == [100, 101]


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX process groups")
def test_kill_group_reaches_the_group_after_its_leader_was_reaped():
    """What `kill_tree` cannot do, and why `kill_group` exists: the launcher
    (group leader) has exited and been waited on, the command it started has
    not."""
    code = ("import subprocess, sys;"
            "p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']);"
            "print(p.pid, flush=True)")
    leader = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE,
                              text=True, encoding="utf-8", **_platform.detach_kwargs())
    grandchild = int(leader.stdout.readline())
    leader.wait(10)
    leader.stdout.close()
    try:
        assert _platform.pid_alive(grandchild)
        assert _platform.kill_tree(leader.pid) is False       # the leader is gone
        assert _platform.kill_group(leader.pid) is True        # its group is not
        deadline = time.monotonic() + 10
        while _platform.pid_alive(grandchild) and time.monotonic() < deadline:
            time.sleep(0.02)
        assert not _platform.pid_alive(grandchild)
    finally:
        # While the grandchild lives its group id cannot be reused; once it is
        # gone the number is free, and a second group kill could find a stranger.
        if _platform.pid_alive(grandchild):
            _platform.kill_group(leader.pid)


# ---- spawn flags, probes, env ----------------------------------------------

def test_windows_detach_kwargs_hide_the_console_and_split_the_group(win):
    flags = _platform.detach_kwargs()["creationflags"]
    assert flags & platutil.CREATE_NEW_PROCESS_GROUP
    assert flags & platutil.CREATE_NO_WINDOW
    # DETACHED_PROCESS cannot be combined with CREATE_NO_WINDOW, and would give
    # every console grandchild a visible window of its own.
    assert not flags & platutil.DETACHED_PROCESS
    assert _platform.self_detach_kwargs() == _platform.detach_kwargs()
    assert _platform.no_window_kwargs() == {"creationflags": platutil.CREATE_NO_WINDOW}


def test_posix_spawn_kwargs(monkeypatch):
    monkeypatch.setattr(platutil, "IS_WINDOWS", False)
    assert _platform.detach_kwargs() == {"start_new_session": True}
    # posix_spawn-compatible: no start_new_session, the child detaches itself.
    assert _platform.self_detach_kwargs() == {"close_fds": False}
    assert _platform.no_window_kwargs() == {}


def test_the_flag_values_are_the_win32_ones():
    assert platutil.CREATE_NEW_PROCESS_GROUP == 0x200
    assert platutil.CREATE_NO_WINDOW == 0x08000000
    assert platutil.DETACHED_PROCESS == 0x8
    for name in ("CREATE_NEW_PROCESS_GROUP", "CREATE_NO_WINDOW", "DETACHED_PROCESS"):
        if hasattr(subprocess, name):  # Windows: must agree with the stdlib
            assert getattr(subprocess, name) == getattr(platutil, name)


def test_windows_probe_pid_never_calls_os_kill(win, monkeypatch):
    monkeypatch.setattr(os, "kill", lambda *a: pytest.fail("os.kill(pid, 0) is CTRL_C_EVENT on Windows"))
    win.procs = {100: (1, 10)}
    _platform.probe_pid(100)
    assert _platform.pid_alive(100) is True
    with pytest.raises(ProcessLookupError):
        _platform.probe_pid(101)
    assert _platform.pid_alive(101) is False
    with pytest.raises(ProcessLookupError):
        _platform.probe_pid(0)


def test_pid_alive_rejects_non_pids():
    for bad in (None, "x", 0, -1, 1.5 - 2):
        assert _platform.pid_alive(bad) is False
    assert _platform.pid_alive(os.getpid()) is True
    assert _platform.pid_alive(str(os.getpid())) is True


def test_utf8_child_env(monkeypatch):
    monkeypatch.setattr(platutil, "IS_WINDOWS", False)
    assert _platform.utf8_child_env({}) == {}
    monkeypatch.setattr(platutil, "IS_WINDOWS", True)
    assert _platform.utf8_child_env({}) == {"PYTHONUTF8": "1"}
    assert _platform.utf8_child_env({"PYTHONUTF8": "0"}) == {"PYTHONUTF8": "0"}  # the user's choice


def test_make_readonly(tmp_path, monkeypatch):
    p = tmp_path / "f"
    p.write_bytes(b"x")
    monkeypatch.setattr(platutil, "IS_WINDOWS", True)
    _platform.make_readonly(str(p))
    assert os.access(p, os.W_OK)  # untouched: Windows could not delete it afterwards
    if sys.platform != "win32":
        monkeypatch.setattr(platutil, "IS_WINDOWS", False)
        _platform.make_readonly(str(p))
        assert (p.stat().st_mode & 0o777) == 0o444


def test_detach_self_is_safe_to_repeat():
    # In a child, so this test process keeps its session. Twice: the second
    # call is "already a leader" and must not raise.
    code = ("import importlib.util, sys;"
            "s = importlib.util.spec_from_file_location('p', sys.argv[1]);"
            "m = importlib.util.module_from_spec(s); s.loader.exec_module(m);"
            "m.detach_self(); m.detach_self(); print('ok')")
    out = subprocess.run([sys.executable, "-c", code, _platform._PATH], capture_output=True,
                         text=True, encoding="utf-8", timeout=60)
    assert out.stdout.strip() == "ok", out.stderr


def test_the_seam_exports_everything_the_server_uses():
    for name in ("flock", "funlock", "replace", "rename", "kill_tree", "kill_group",
                 "detach_kwargs", "self_detach_kwargs", "detach_self", "no_window_kwargs",
                 "probe_pid", "pid_alive", "utf8_child_env", "make_readonly"):
        assert getattr(_platform, name) is getattr(platutil, name)


# ---- real Windows -----------------------------------------------------------

_HOLD_LOCK = textwrap.dedent("""
    import importlib.util, sys, time
    spec = importlib.util.spec_from_file_location("platutil", sys.argv[1])
    platutil = importlib.util.module_from_spec(spec); spec.loader.exec_module(platutil)
    fh = open(sys.argv[2], "r+", encoding="utf-8")
    assert platutil.flock(fh, blocking=False)
    fh.seek(0); fh.write("owner record"); fh.flush()
    print("locked", flush=True)
    sys.stdin.readline()          # hold until the test says so
    platutil.funlock(fh)
    print("released", flush=True)
    sys.stdin.readline()
""")

_TRY_LOCK = textwrap.dedent("""
    import importlib.util, sys
    spec = importlib.util.spec_from_file_location("platutil", sys.argv[1])
    platutil = importlib.util.module_from_spec(spec); spec.loader.exec_module(platutil)
    fh = open(sys.argv[2], "r+", encoding="utf-8")
    print("got" if platutil.flock(fh, blocking=False) else "held", open(sys.argv[2], encoding="utf-8").read())
""")


def _try_lock(path):
    out = subprocess.run([sys.executable, "-c", _TRY_LOCK, _platform._PATH, str(path)],
                         capture_output=True, text=True, encoding="utf-8", timeout=60)
    assert out.returncode == 0, out.stderr
    return out.stdout.strip()


@windows_only
def test_real_lock_excludes_a_second_process_while_a_third_reads_the_file(tmp_path):
    path = tmp_path / "routines.lock"
    path.write_text("", encoding="utf-8")
    holder = subprocess.Popen([sys.executable, "-c", _HOLD_LOCK, _platform._PATH, str(path)],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              text=True, encoding="utf-8")
    try:
        assert holder.stdout.readline().strip() == "locked"
        # Another process cannot take the lock, but reads the locked file's
        # contents fine: the lock byte is not part of the data.
        assert _try_lock(path) == "held owner record"
        # And so can this one, with a plain open.
        assert path.read_text(encoding="utf-8") == "owner record"
        with open(path, "r+", encoding="utf-8") as fh:  # writers are not blocked either
            fh.write("OWNER")
        holder.stdin.write("\n")
        holder.stdin.flush()
        assert holder.stdout.readline().strip() == "released"
        assert _try_lock(path).startswith("got")
    finally:
        holder.kill()
        holder.wait(30)
        holder.stdin.close()
        holder.stdout.close()


@windows_only
def test_real_lock_is_released_when_the_holder_dies(tmp_path):
    path = tmp_path / "l.lock"
    path.write_text("", encoding="utf-8")
    holder = subprocess.Popen([sys.executable, "-c", _HOLD_LOCK, _platform._PATH, str(path)],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              text=True, encoding="utf-8")
    try:
        assert holder.stdout.readline().strip() == "locked"
        assert _try_lock(path).startswith("held")
    finally:
        holder.kill()
        holder.wait(30)
        holder.stdin.close()
        holder.stdout.close()
    assert _try_lock(path).startswith("got")


@windows_only
def test_real_shared_locks_coexist_and_exclude_a_writer(tmp_path):
    path = tmp_path / "l.lock"
    path.write_text("", encoding="utf-8")
    with open(path, "r+", encoding="utf-8") as a, open(path, "r+", encoding="utf-8") as b, \
            open(path, "r+", encoding="utf-8") as c:
        assert _platform.flock(a, exclusive=False, blocking=False) is True
        assert _platform.flock(b, exclusive=False, blocking=False) is True
        assert _platform.flock(c, exclusive=True, blocking=False) is False
        _platform.funlock(a)
        _platform.funlock(b)
        assert _platform.flock(c, exclusive=True, blocking=False) is True
        _platform.funlock(c)
        _platform.funlock(c)  # unlocking an unlocked handle is a no-op, as flock's is


@windows_only
def test_real_lock_does_not_move_the_file_position(tmp_path):
    path = tmp_path / "l.lock"
    path.write_bytes(b"0123456789")
    fd = os.open(path, os.O_RDWR)
    try:
        os.lseek(fd, 4, os.SEEK_SET)
        assert _platform.flock(fd, blocking=False) is True
        assert os.lseek(fd, 0, os.SEEK_CUR) == 4
        _platform.funlock(fd)
        assert os.path.getsize(path) == 10  # the far byte never became part of the file
    finally:
        os.close(fd)


@windows_only
def test_real_replace_succeeds_once_a_reader_lets_go(tmp_path):
    target = tmp_path / "state.json"
    target.write_text("old", encoding="utf-8")
    tmp = tmp_path / "state.json.tmp"
    tmp.write_text("new", encoding="utf-8")
    reader = open(target, encoding="utf-8")  # no FILE_SHARE_DELETE: blocks a replace
    with pytest.raises(PermissionError):
        os.replace(tmp, target)             # the failure the seam exists for
    threading.Timer(0.3, reader.close).start()
    _platform.replace(str(tmp), str(target))
    assert target.read_text(encoding="utf-8") == "new"


@windows_only
def test_real_replace_raises_when_the_reader_never_lets_go(tmp_path):
    target = tmp_path / "state.json"
    target.write_text("old", encoding="utf-8")
    tmp = tmp_path / "state.json.tmp"
    tmp.write_text("new", encoding="utf-8")
    with open(target, encoding="utf-8"):
        started = time.monotonic()
        with pytest.raises(PermissionError):
            _platform.replace(str(tmp), str(target), timeout=0.3)
        assert time.monotonic() - started >= 0.3


_SPAWN_GRANDCHILD = ("import subprocess, sys, time;"
                     "p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)']);"
                     "print(p.pid, flush=True); time.sleep(120)")


@windows_only
def test_real_kill_tree_kills_a_grandchild():
    child = subprocess.Popen([sys.executable, "-c", _SPAWN_GRANDCHILD], stdout=subprocess.PIPE,
                             text=True, encoding="utf-8", **_platform.detach_kwargs())
    try:
        grandchild = int(child.stdout.readline())
        assert _platform.pid_alive(grandchild)
        assert _platform.kill_tree(child.pid) is True
        assert child.wait(30) != 0
        deadline = time.monotonic() + 30
        while _platform.pid_alive(grandchild) and time.monotonic() < deadline:
            time.sleep(0.05)
        assert not _platform.pid_alive(grandchild)
        assert _platform.kill_tree(child.pid) is False  # already gone: no raise
    finally:
        child.kill()
        child.stdout.close()


@windows_only
def test_real_tree_walk_finds_this_process_s_children():
    api = platutil._win32()
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
    try:
        assert child.pid in platutil._win_descendants(api, os.getpid())
        pairs = dict(api.snapshot())
        assert pairs[child.pid] == os.getpid()
        assert api.created_at(child.pid) >= api.created_at(os.getpid())
    finally:
        child.kill()
        child.wait(30)


@windows_only
def test_real_probe_pid_live_dead_and_exited_but_still_held():
    _platform.probe_pid(os.getpid())
    proc = subprocess.Popen([sys.executable, "-c", "pass"])
    proc.wait(60)
    # `proc` still holds the process handle, so the pid still OPENS; it must
    # read as gone all the same.
    with pytest.raises(ProcessLookupError):
        _platform.probe_pid(proc.pid)
    assert _platform.pid_alive(proc.pid) is False
    assert _platform.pid_alive(4) is True  # System: exists, not ours to open


@windows_only
def test_real_detached_child_survives_and_has_no_console_window(tmp_path):
    out = tmp_path / "child.txt"
    # "No console window" = no window handle at all, or one that is not shown
    # (newer Windows builds hand a headless console a hidden pseudo-window).
    code = ("import ctypes, sys, time;"
            "k = ctypes.WinDLL('kernel32'); u = ctypes.WinDLL('user32');"
            "k.GetConsoleWindow.restype = ctypes.c_void_p; u.IsWindowVisible.argtypes = [ctypes.c_void_p];"
            "h = k.GetConsoleWindow();"
            "open(sys.argv[1], 'w', encoding='utf-8').write(str(bool(h and u.IsWindowVisible(h))));"
            "time.sleep(120)")
    # A parent that spawns the detached child and exits at once.
    parent = ("import subprocess, sys;"
              "from fused_render import _platform;"
              "p = subprocess.Popen([sys.executable, '-c', sys.argv[1], sys.argv[2]],"
              " stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,"
              " **_platform.detach_kwargs());"
              "print(p.pid)")
    repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    done = subprocess.run([sys.executable, "-c", parent, code, str(out)], capture_output=True,
                          text=True, encoding="utf-8", timeout=120, cwd=repo)
    assert done.returncode == 0, done.stderr
    pid = int(done.stdout)
    try:
        deadline = time.monotonic() + 60
        while not (out.exists() and out.read_text(encoding="utf-8")) and time.monotonic() < deadline:
            time.sleep(0.05)
        assert out.read_text(encoding="utf-8") == "False"  # nothing on screen
        assert _platform.pid_alive(pid)                      # outlived its parent
    finally:
        _platform.kill_tree(pid)
