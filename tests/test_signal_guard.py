"""tests/conftest.py's guard against a test signalling the test run itself.

A fake process in a test carries a made-up pid. When product code signals that
number for real, whoever owns it on the machine dies; on CI it was an xdist
worker (PR #2510: `[gw1] node down: Not properly terminated`). The guard turns
that into a failure of the test that did it. These tests pin what it refuses.
"""
import os
import subprocess
import sys
import threading
from pathlib import Path

import pytest

linux_only = pytest.mark.skipif(not sys.platform.startswith("linux"),
                                reason="the guard reads /proc/<pid>/status")


@pytest.fixture
def guard(request):
    """The module pytest loaded as tests/conftest.py (a bare `import conftest`
    can bind to a template's own conftest, see test_xdist_budget.py)."""
    here = Path(__file__).with_name("conftest.py")
    for plugin in request.config.pluginmanager.get_plugins():
        path = getattr(plugin, "__file__", None)
        if path and os.path.exists(path) and os.path.samefile(path, here):
            return plugin
    raise LookupError(f"{here} is not a registered pytest plugin")


def _status(tgid, ppid):
    return lambda pid: f"Name:\tpython\nTgid:\t{tgid}\nPid:\t{pid}\nPPid:\t{ppid}\n"


def test_a_thread_of_the_test_process_is_the_test_process(guard):
    # Linux delivers kill(<thread id>) to the whole process.
    assert "thread" in guard._test_run_process(4242, me=100, parent=50, worker=True,
                                               read=_status(100, 50))
    assert guard._test_run_process(100, me=100, parent=50, worker=True,
                                   read=_status(100, 50)) == ""  # own pid: refused elsewhere


def test_the_controller_and_the_other_workers_are_named(guard):
    probe = dict(me=100, parent=50, worker=True)
    assert "controller" in guard._test_run_process(50, read=_status(50, 1), **probe)
    assert "controller" in guard._test_run_process(57, read=_status(50, 1), **probe)   # its thread
    assert "another xdist worker" in guard._test_run_process(101, read=_status(101, 50), **probe)
    assert "another xdist worker" in guard._test_run_process(4242, read=_status(101, 50), **probe)


def test_a_tests_own_children_and_strangers_are_left_alone(guard):
    probe = dict(me=100, parent=50, worker=True)
    assert guard._test_run_process(300, read=_status(300, 100), **probe) == ""   # a child
    assert guard._test_run_process(400, read=_status(400, 300), **probe) == ""   # a grandchild
    assert guard._test_run_process(500, read=_status(500, 1), **probe) == ""     # reparented
    # Outside xdist the parent is a shell and its other children are not ours.
    assert guard._test_run_process(600, me=100, parent=50, worker=False,
                                   read=_status(600, 50)) == ""


def test_a_pid_that_cannot_be_read_is_nobody(guard):
    def gone(pid):
        raise FileNotFoundError(pid)

    assert guard._test_run_process(4242, me=100, parent=50, worker=True, read=gone) == ""
    assert guard._test_run_process(4242, me=100, parent=50, worker=True,
                                   read=lambda pid: "garbage") == ""
    assert guard._test_run_process("x", me=100, parent=50, worker=True) == ""


@linux_only
def test_a_real_thread_id_of_this_process_is_recognised(guard):
    hold = threading.Event()
    thread = threading.Thread(target=hold.wait, args=(30,))
    thread.start()
    try:
        assert thread.native_id != os.getpid()
        assert "thread" in guard._test_run_process(thread.native_id)
    finally:
        hold.set()
        thread.join()


@linux_only
def test_a_real_child_is_not_refused(guard):
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        assert guard._test_run_process(child.pid) == ""
    finally:
        child.kill()   # goes through the guard: a child must stay killable
        child.wait(30)
    assert child.returncode != 0
