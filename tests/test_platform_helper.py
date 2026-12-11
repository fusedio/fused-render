"""`fused_render._platform`: advisory file locks, tree kill and detach kwargs
behave the same through the POSIX and the Windows branch."""
import os
import subprocess
import sys
import time

import pytest

from fused_render import _platform


def test_flock_nonblocking_reports_contention(tmp_path):
    p = tmp_path / "l"
    a = open(p, "a")
    b = open(p, "a")
    try:
        assert _platform.flock(a, blocking=False) is True
        assert _platform.flock(b, blocking=False) is False
        _platform.funlock(a)
        assert _platform.flock(b, blocking=False) is True
        _platform.funlock(b)
    finally:
        a.close()
        b.close()


def test_flock_accepts_raw_fd(tmp_path):
    fd = os.open(tmp_path / "l", os.O_CREAT | os.O_RDWR)
    try:
        assert _platform.flock(fd, blocking=False) is True
        _platform.funlock(fd)
    finally:
        os.close(fd)


def test_flock_blocking_waits_for_release(tmp_path):
    import threading
    p = tmp_path / "l"
    a = open(p, "a")
    b = open(p, "a")
    got = []
    try:
        _platform.flock(a)
        t = threading.Thread(target=lambda: got.append(_platform.flock(b)))
        t.start()
        time.sleep(0.3)
        assert got == []
        _platform.funlock(a)
        t.join(5)
        assert got == [True]
    finally:
        a.close()
        b.close()


def test_kill_tree_kills_group_and_swallows_missing():
    proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"],
                            **_platform.detach_kwargs())
    assert _platform.kill_tree(proc.pid) is True
    assert proc.wait(10) != 0
    assert _platform.kill_tree(proc.pid) is False  # already gone: no raise


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX detach kwargs")
def test_detach_kwargs_posix():
    assert _platform.detach_kwargs() == {"start_new_session": True}


def test_import_never_raises_without_posix_modules():
    code = (
        "import sys\n"
        "for n in ('fcntl','pwd','termios','pty','resource'): sys.modules[n] = None\n"
        "from fused_render import _platform\n"
        "print(_platform.IS_WINDOWS)\n"
    )
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
    assert out.returncode == 0, out.stderr


def test_probe_pid_alive_and_gone():
    _platform.probe_pid(os.getpid())
    proc = subprocess.Popen([sys.executable, "-c", "pass"])
    proc.wait()
    with pytest.raises(ProcessLookupError):
        _platform.probe_pid(proc.pid)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX process groups")
def test_kill_tree_spares_the_callers_own_group(monkeypatch):
    """The caller's own pid is signalled alone, never through `killpg`: whether
    or not this process leads its group (it does under `-n 0` from a shell, it
    does not in an xdist worker), a group signal there would take the caller's
    siblings down with it."""
    seen = []
    monkeypatch.setattr(os, "killpg", lambda *a: seen.append(a))
    assert _platform.kill_tree(os.getpid(), 0) is True
    assert seen == []


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX pids")
def test_no_kill_is_sent_for_a_pid_that_names_a_group_or_nothing(monkeypatch):
    """`kill(2)` reads 0 as "my own group", -1 as "everyone" and -N as group N.
    A pid file that is empty, zeroed or torn must not become any of those, and
    `kill_group` must never be pointed at the group the caller itself is in."""
    sent = []
    monkeypatch.setattr(os, "kill", lambda *a: sent.append(("kill",) + a))
    monkeypatch.setattr(os, "killpg", lambda *a: sent.append(("killpg",) + a))
    own = os.getpgid(0)
    for pid in (0, 1, -1, -own, None, "4242", True):
        assert _platform.kill_tree(pid) is False, pid
        assert _platform.kill_group(pid) is False, pid
    assert _platform.kill_group(own) is False
    assert sent == []


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX pids")
def test_kill_tree_sends_nothing_once_the_pid_is_gone(monkeypatch):
    """A reaped child's pid is free for anyone: after the lookup says "no such
    process", no signal goes out by that number."""
    proc = subprocess.Popen([sys.executable, "-c", "pass"])
    proc.wait(30)
    sent = []
    monkeypatch.setattr(os, "kill", lambda *a: sent.append(a))
    monkeypatch.setattr(os, "killpg", lambda *a: sent.append(a))
    assert _platform.kill_tree(proc.pid) is False
    assert sent == []


_OWN_GROUP_PROBE = """
import os, subprocess, sys
from fused_render import _platform
# A child that has NOT detached: it is in this process's own group.
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
try:
    assert os.getpgid(child.pid) == os.getpgid(0) == os.getpid()
    print("group", _platform.kill_group(os.getpgid(child.pid)), flush=True)
    print("tree", _platform.kill_tree(os.getpid(), 0), flush=True)
    print("child", "alive" if child.poll() is None else "dead", flush=True)
finally:
    child.kill()
    child.wait(30)
"""


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX process groups")
def test_a_child_that_has_not_detached_cannot_take_its_parents_group_down():
    """What a worker that detaches ITSELF looks like until its `setsid` lands:
    still in its parent's group. A group kill aimed at that group is the parent
    killing itself and everything beside it, so the seam refuses it. Run in a
    process that leads a group of its own, so a regression kills that process
    (seen here as a -9 exit) and never the test run."""
    repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    env = {**os.environ, "PYTHONPATH": repo + os.pathsep + os.environ.get("PYTHONPATH", "")}
    done = subprocess.run([sys.executable, "-c", _OWN_GROUP_PROBE], env=env,
                          capture_output=True, text=True, encoding="utf-8", timeout=120,
                          **_platform.detach_kwargs())
    assert done.returncode == 0, (done.returncode, done.stdout, done.stderr)
    assert done.stdout.split() == ["group", "False", "tree", "True", "child", "alive"]


def _as_windows(monkeypatch):
    # What os.path / os.sep ARE on Windows, so the drive-root and case rules run
    # on any host.
    import ntpath

    monkeypatch.setattr(os, "path", ntpath)
    monkeypatch.setattr(os, "sep", "\\")


def test_is_within_posix_is_case_sensitive_and_segment_aware():
    assert _platform.is_within("/a/b/c", "/a/b")
    assert _platform.is_within("/a/b", "/a/b")
    assert not _platform.is_within("/a/b", "/a/b", strict=True)
    assert not _platform.is_within("/a/bc", "/a/b")
    assert not _platform.is_within("/A/b/c", "/a/b")
    assert _platform.is_within("/a", "/")
    assert _platform.is_within("/", "/")


def test_is_within_windows_drive_root_and_case(monkeypatch):
    _as_windows(monkeypatch)
    # A drive root already ends in the separator: root + os.sep is "C:\\\\".
    assert _platform.is_within("C:\\Users\\me", "C:\\")
    assert _platform.is_within("c:\\users\\me", "C:\\")
    assert _platform.is_within("C:\\", "C:\\")
    assert not _platform.is_within("C:\\", "C:\\", strict=True)
    assert _platform.is_within("C:\\Users\\me\\a", "c:\\USERS")
    assert not _platform.is_within("C:\\Users2", "C:\\Users")
    assert not _platform.is_within("D:\\Users", "C:\\")


def test_is_within_fs_root_refused_when_asked_posix():
    assert _platform.is_within("/etc/passwd", "/")
    assert not _platform.is_within("/etc/passwd", "/", fs_root_ok=False)
    assert not _platform.is_within("/", "/", fs_root_ok=False)
    assert _platform.is_within("/a/b", "/a", fs_root_ok=False)


def test_is_within_fs_root_refused_when_asked_windows(monkeypatch):
    _as_windows(monkeypatch)
    for root in ("C:\\", "D:\\"):
        assert not _platform.is_within(root + "secrets\\x", root, fs_root_ok=False)
    assert not _platform.is_within("\\\\srv\\share\\a", "\\\\srv\\share\\", fs_root_ok=False)
    assert _platform.is_within("D:\\apps\\x", "D:\\apps", fs_root_ok=False)


def test_is_within_empty_and_trailing_separator():
    assert not _platform.is_within("", "/")
    assert not _platform.is_within("/a", "")
    # Old `path.startswith(root + "/")` semantics: a trailing slash is "beneath".
    assert _platform.is_within("/a/b/", "/a/b", strict=True)
    assert _platform.is_within("/a/b/", "/a/b")
    assert not _platform.is_within("/", "/", strict=True)
    assert not _platform.is_within("/a/b", "/a/b", strict=True)
