"""`fused_render._platform`: advisory file locks, tree kill and detach kwargs
behave the same through the POSIX and the Windows branch."""
import ntpath
import os
import subprocess
import sys
import time

import pytest
from hypothesis import given, strategies as st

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
def test_kill_tree_spares_the_callers_own_group():
    """A pid that leads no group of its own (the caller's own pid, here) is
    signalled alone, never through `killpg`, which would take the whole group."""
    import signal
    seen = []
    orig = os.killpg
    os.killpg = lambda *a: seen.append(a)
    try:
        assert _platform.kill_tree(os.getpid(), 0) is True
    finally:
        os.killpg = orig
    leader = os.getpgid(os.getpid()) == os.getpid()
    assert bool(seen) == leader


SEGS = st.lists(st.sampled_from(["a", "b", "A", "ab"]), max_size=3)
POSIX = st.tuples(st.just(""), SEGS, st.booleans(), st.just("/"))
WINDOWS = st.tuples(st.sampled_from(["C:", "c:", "D:", "{s}{s}srv{s}share", "{s}{s}SRV{s}Share"]),
                    SEGS, st.booleans(), st.sampled_from("\\/"))


def _spell(drive, segs, trail, sep):
    return drive.format(s=sep) + sep + sep.join(segs) + sep * trail


@pytest.mark.parametrize("windows", [False, True])
@given(data=st.data(), strict=st.booleans(), fs_root_ok=st.booleans())
def test_is_within_is_a_segment_prefix_check(windows, data, strict, fs_root_ok):
    (pd, ps, pt, psep), (rd, rs, rt, rsep) = data.draw(st.tuples(*[WINDOWS if windows else POSIX] * 2))
    pt, rt = pt and bool(ps), rt and bool(rs)
    fold = str.lower if windows else str
    within = fold(pd) == fold(rd) and [fold(x) for x in ps[: len(rs)]] == [fold(x) for x in rs]
    same = len(ps) == len(rs) and not (pt and not rt)
    path, root = _spell(pd, ps, pt, psep), _spell(rd, rs, rt, rsep)
    with pytest.MonkeyPatch.context() as mp:
        if windows:
            mp.setattr(os, "path", ntpath)
            mp.setattr(os, "sep", "\\")
        got = _platform.is_within(path, root, strict=strict, fs_root_ok=fs_root_ok)
        assert not _platform.is_within("", root) and not _platform.is_within(path, "")
    assert got == (within and not (strict and same) and (fs_root_ok or bool(rs)))
