"""`tasks.warm()` — the boot-time read that makes the first listing fast.

The process starts with the transcript caches empty, and the first
`_task_rows` reads every transcript from byte zero inside whichever request
asked first. `warm` does that read once, on a thread of its own, at startup.
These tests pin the contract: a warm listing reads nothing, a failing warm
raises nothing, and the endpoints keep answering while a warm is under way.
"""

import builtins
import os
import threading

import pytest

from fused_render import tasks_store
from fused_render.server.routers import claude_sessions as sessions_mod
from fused_render.server.routers import tasks as tasks_mod
from tests.test_tasks_api import _already_using, _ai_title, _assistant, _user, _write_transcript


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))


@pytest.fixture(autouse=True)
def projects_dir(tmp_path, monkeypatch):
    d = tmp_path / "claude-projects"
    d.mkdir()
    monkeypatch.setattr(tasks_store, "PROJECTS_DIR", str(d))
    monkeypatch.setattr(sessions_mod, "PROJECTS_DIR", str(d))
    return d


@pytest.fixture(autouse=True)
def state_dir(tmp_path, monkeypatch):
    d = tmp_path / "state" / "claude-sessions"
    d.mkdir(parents=True)
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(d))
    monkeypatch.setattr(sessions_mod, "STATE_DIR", str(d))
    _already_using(d)
    return d


@pytest.fixture(autouse=True)
def _clear_caches():
    tasks_mod.reset_cache()
    yield
    tasks_mod.reset_cache()


def _transcript(projects_dir, sid="sess-a"):
    return _write_transcript(projects_dir, sid, "/home/me/proj", [
        _user("pull today's news", 1_700_000_000.0),
        _assistant("done", 1_700_000_010.0),
        _ai_title("Pull today's news"),
    ])


def _opens_of(monkeypatch, path):
    """Count how many times `path` is opened for reading."""
    opened = []
    real_open = builtins.open

    def counting_open(file, *args, **kwargs):
        if str(file) == str(path):
            opened.append(file)
        return real_open(file, *args, **kwargs)

    monkeypatch.setattr(builtins, "open", counting_open)
    return opened


def test_warm_fills_the_scan_cache(projects_dir):
    path = _transcript(projects_dir)
    assert str(path) not in tasks_mod._SCAN

    tasks_mod.warm()

    rec = tasks_mod._SCAN[str(path)]
    assert rec["count"] == 1
    assert rec["title"] == "Pull today's news"


def test_a_listing_after_warm_does_not_reopen_an_unchanged_transcript(
        projects_dir, monkeypatch):
    path = _transcript(projects_dir)
    # Old enough that liveness does not tail it either: `_live` reads the last
    # 16KB of any transcript touched in the last 90s, on purpose, every time.
    os.utime(path, (1_700_000_000, 1_700_000_000))
    tasks_mod.warm()

    opened = _opens_of(monkeypatch, path)
    rows = tasks_mod._task_rows()

    assert [r["key"] for r in rows] == ["sess-a"]
    assert opened == [], "a warm listing is stats only; the bytes were read at warm"


def test_a_transcript_that_grew_after_warm_is_read_from_its_offset(
        projects_dir, monkeypatch):
    path = _transcript(projects_dir)
    tasks_mod.warm()
    before = tasks_mod._SCAN[str(path)]["offset"]
    with path.open("a") as f:
        f.write('{"type":"user","uuid":"sess-a-9","sessionId":"sess-a",'
                '"cwd":"/home/me/proj","timestamp":"2023-11-14T22:14:00Z",'
                '"message":{"role":"user","content":"and tomorrow"}}\n')

    rows = tasks_mod._task_rows()

    assert rows[0]["message_count"] == 2
    assert tasks_mod._SCAN[str(path)]["offset"] > before


def test_warm_swallows_a_failing_listing(monkeypatch):
    def boom(only=None):
        raise RuntimeError("disk on fire")
    monkeypatch.setattr(tasks_mod, "_build_task_rows", boom)

    tasks_mod.warm()  # must not raise: a cold first request is the only cost


def test_a_request_during_warm_waits_for_that_scan_rather_than_starting_another(
        projects_dir, monkeypatch):
    """Two cold callers must not both read every transcript. The lock makes the
    second wait for the first, and the first's cache is what it then reads."""
    path = _transcript(projects_dir)
    entered = threading.Event()
    release = threading.Event()
    real_build = tasks_mod._build_task_rows
    calls = []

    def slow_build(only=None):
        calls.append(threading.current_thread().name)
        entered.set()
        release.wait(5)
        return real_build(only)
    monkeypatch.setattr(tasks_mod, "_build_task_rows", slow_build)

    warm = threading.Thread(target=tasks_mod.warm, name="warm")
    warm.start()
    assert entered.wait(5)
    # The "request" lands while warm is still inside the scan.
    result = {}
    req = threading.Thread(
        target=lambda: result.setdefault("rows", tasks_mod._task_rows()), name="req")
    req.start()
    req.join(0.2)
    assert req.is_alive(), "the request must block on the lock, not run alongside"
    assert calls == ["warm"]

    release.set()
    warm.join(5)
    req.join(5)
    assert [r["key"] for r in result["rows"]] == ["sess-a"]
    assert calls == ["warm", "req"], "the request ran only after warm let go"
    assert str(path) in tasks_mod._SCAN


# ----------------------------------- a new stamp: adopt, then read again (D1610)


def _sixteen(projects_dir):
    """Enough transcripts that a missing index is a new stamp, not a launch."""
    return [_transcript(projects_dir, f"sess-{i:02d}") for i in range(16)]


def test_a_new_stamp_lists_from_the_last_index_and_then_reads_every_file_again(
        projects_dir, state_dir, monkeypatch):
    import sqlite3

    from fused_render import tasks_index

    paths = _sixteen(projects_dir)
    for path in paths:
        os.utime(path, (1_700_000_000, 1_700_000_000))
    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: "a" * 16)
    tasks_mod.warm()
    # What an OLDER derivation would have stored: a title today's does not give.
    con = sqlite3.connect(tasks_index.path())
    for (p, scan) in con.execute("SELECT path, scan FROM transcripts").fetchall():
        con.execute("UPDATE transcripts SET scan=? WHERE path=?",
                    (scan.replace("Pull today's news", "An older derivation's title"), p))
    con.commit()
    con.close()
    tasks_mod.reset_cache()

    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: "b" * 16)
    gate = threading.Event()
    real_rescan = tasks_mod._rescan

    def held_rescan(path):
        gate.wait(10)
        return real_rescan(path)
    monkeypatch.setattr(tasks_mod, "_rescan", held_rescan)
    opened = _opens_of(monkeypatch, paths[0])

    tasks_mod.warm()

    # The first listing is out before any transcript is read: the adopted facts.
    assert opened == []
    rows = tasks_mod._task_rows()
    assert len(rows) == 16
    assert {r["title"] for r in rows} == {"An older derivation's title"}
    assert len(tasks_index.provisional()) == 16

    gate.set()
    tasks_mod._reindex_thread.join(10)
    assert not tasks_mod._reindex_thread.is_alive()

    # ...and every one of them is then this derivation's own.
    assert tasks_index.provisional() == []
    assert {r["title"] for r in tasks_mod._task_rows()} == {"Pull today's news"}
    tasks_index.save(tasks_mod._SCAN, tasks_mod._BUILD_LOCK)
    con = sqlite3.connect(tasks_index.path())
    stored = con.execute("SELECT count(*) FROM transcripts WHERE scan LIKE ?",
                         ("%Pull today's news%",)).fetchone()[0]
    con.close()
    assert stored == 16


def test_reset_cache_stops_a_reindex_in_flight(projects_dir, state_dir, monkeypatch):
    from fused_render import tasks_index

    _sixteen(projects_dir)
    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: "a" * 16)
    tasks_mod.warm()
    tasks_mod.reset_cache()
    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: "b" * 16)
    entered = threading.Event()
    gate = threading.Event()
    real_rescan = tasks_mod._rescan

    def held_rescan(path):
        entered.set()
        gate.wait(10)
        return real_rescan(path)
    monkeypatch.setattr(tasks_mod, "_rescan", held_rescan)
    settled = []
    monkeypatch.setattr(tasks_index, "settle", settled.append)
    tasks_mod.warm()
    thread = tasks_mod._reindex_thread
    assert entered.wait(10)

    # The reset asks the reindex to stop and waits for it; the read it is in
    # the middle of is let finish only once that has been asked.
    stopper = threading.Thread(target=tasks_mod.reset_cache)
    stopper.start()
    assert tasks_mod._reindex_stop.wait(10)
    gate.set()
    stopper.join(10)
    thread.join(10)

    assert not thread.is_alive() and not stopper.is_alive()
    assert settled == [], "the read in flight was dropped, not swapped in"
    assert tasks_mod._SCAN == {}


def test_with_the_watcher_a_request_during_the_first_build_takes_its_result(
        projects_dir, monkeypatch):
    """Switched on BEFORE the first build, the snapshot path makes a waiting
    request share that build; it used to queue behind it and run its own."""
    from fused_render import tasks_watch

    _transcript(projects_dir)
    monkeypatch.setattr(tasks_watch, "running", lambda: True)
    # No builder loop in a test: the first build is the only one there is.
    monkeypatch.setattr(tasks_mod, "_builder_loop", lambda: None)
    entered = threading.Event()
    release = threading.Event()
    waiting = threading.Event()
    real_build = tasks_mod._build_task_rows
    real_await = tasks_mod._await_snapshot
    calls = []

    def slow_build(only=None):
        calls.append(threading.current_thread().name)
        entered.set()
        release.wait(10)
        return real_build(only)

    def seen_await(at_least, timeout):
        waiting.set()
        return real_await(at_least, timeout)
    monkeypatch.setattr(tasks_mod, "_build_task_rows", slow_build)
    monkeypatch.setattr(tasks_mod, "_await_snapshot", seen_await)

    warm = threading.Thread(target=tasks_mod.warm, name="warm")
    warm.start()
    assert entered.wait(10)
    result = {}
    req = threading.Thread(
        target=lambda: result.setdefault("rows", tasks_mod._task_rows()), name="req")
    req.start()
    # The request is waiting on the snapshot — the path that shares the build
    # in flight — before that build is let go. (On the old order it never got
    # here: it queued on the build lock and then built for itself.)
    assert waiting.wait(10)
    release.set()
    warm.join(10)
    req.join(10)

    assert [r["key"] for r in result["rows"]] == ["sess-a"]
    assert calls == ["warm"], "one build, shared"


def test_a_builder_that_cannot_start_leaves_requests_building_for_themselves(
        projects_dir, monkeypatch):
    """The snapshot path is switched on before the first build; with nothing
    to feed it, it has to be switched back off."""
    from fused_render import tasks_watch

    _transcript(projects_dir)
    monkeypatch.setattr(tasks_watch, "running", lambda: True)

    class NoThread:
        def __init__(self, *args, **kwargs):
            pass

        def start(self):
            raise RuntimeError("can't start new thread")

    with monkeypatch.context() as patch:
        patch.setattr(tasks_mod.threading, "Thread", NoThread)
        with pytest.raises(RuntimeError):
            tasks_mod.warm()

    assert tasks_mod._builder_on is False
    assert [r["key"] for r in tasks_mod._task_rows()] == ["sess-a"]


def test_a_transcript_that_cannot_be_read_again_keeps_no_adopted_fact(
        projects_dir, state_dir, monkeypatch):
    import sqlite3

    from fused_render import tasks_index

    paths = [str(p) for p in _sixteen(projects_dir)]
    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: "a" * 16)
    tasks_mod.warm()
    tasks_mod.reset_cache()
    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: "b" * 16)
    unreadable = paths[3]
    real_rescan = tasks_mod._rescan
    monkeypatch.setattr(tasks_mod, "_rescan",
                        lambda path: None if path == unreadable else real_rescan(path))

    tasks_mod.warm()
    tasks_mod._reindex_thread.join(10)

    assert tasks_index.provisional() == []
    assert unreadable not in tasks_mod._SCAN, "the adopted record went with the failed read"
    assert unreadable not in tasks_store._HEAD_CACHE
    assert tasks_index.save(tasks_mod._SCAN, tasks_mod._BUILD_LOCK) == 15
    con = sqlite3.connect(tasks_index.path())
    stored = {row[0] for row in con.execute("SELECT path FROM transcripts")}
    con.close()
    assert unreadable not in stored
    # The next build reads it as it reads any file it holds nothing for.
    assert len(tasks_mod._task_rows()) == 16 and unreadable in tasks_mod._SCAN


def test_a_lock_free_read_overtaken_by_the_swap_does_not_put_the_old_record_back(
        projects_dir, monkeypatch):
    """`_scan` outside the build lock (the export, teardown, the queue) on a
    record `_reindex` replaces while the read runs."""
    path = str(_transcript(projects_dir))
    adopted = tasks_mod._rescan(path)
    adopted["title"] = "an older derivation's title"
    tasks_mod._SCAN[path] = adopted
    with open(path, "a") as f:
        f.write('{"type":"user","uuid":"u9","sessionId":"sess-a","cwd":"/home/me/proj",'
                '"timestamp":"2023-11-14T22:14:00Z",'
                '"message":{"role":"user","content":"and tomorrow"}}\n')
    reading = threading.Event()
    gate = threading.Event()
    real_read = tasks_mod._read_scan

    def held_read(p, rec):
        if rec is adopted:
            reading.set()
            gate.wait(10)
        return real_read(p, rec)
    monkeypatch.setattr(tasks_mod, "_read_scan", held_read)
    result = {}
    reader = threading.Thread(target=lambda: result.setdefault("rec", tasks_mod._scan(path)))
    reader.start()
    assert reading.wait(10)

    fresh = tasks_mod._rescan(path)  # what `_reindex` swaps in
    with tasks_mod._SCAN_LOCK:
        tasks_mod._SCAN[path] = fresh
    gate.set()
    reader.join(10)

    assert tasks_mod._SCAN[path] is fresh
    assert result["rec"] is fresh and fresh["title"] == "Pull today's news"
    assert fresh["count"] == 2


def test_teardown_reads_the_worktree_list_again_while_the_record_is_adopted(
        projects_dir, monkeypatch):
    from fused_render import tasks_index

    path = str(_transcript(projects_dir))
    adopted = tasks_mod._rescan(path)
    adopted["worktrees"] = ["/repo/.claude/worktrees/an-older-derivation-s-guess"]
    tasks_mod._SCAN[path] = adopted
    task = {"path": path}

    monkeypatch.setattr(tasks_index, "_provisional", {path})
    # The list about to be REMOVED is read again...
    assert tasks_mod._recorded_worktrees(task, own=True) == []
    # ...the one that is only shown, or protects another task's worktree, is
    # not: reading every adopted transcript for it would be the cold read.
    rescans = []
    monkeypatch.setattr(tasks_mod, "_rescan", lambda p: rescans.append(p))
    assert tasks_mod._recorded_worktrees(task) == adopted["worktrees"]
    assert rescans == []
    monkeypatch.setattr(tasks_index, "_provisional", set())
    assert tasks_mod._recorded_worktrees(task, own=True) == adopted["worktrees"]


def test_a_head_that_could_not_be_read_again_is_not_banked_as_an_empty_one(
        projects_dir, state_dir, monkeypatch):
    from fused_render import tasks_index

    paths = [str(p) for p in _sixteen(projects_dir)]
    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: "a" * 16)
    tasks_mod.warm()
    tasks_mod.reset_cache()
    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: "b" * 16)
    flaky = paths[5]
    real_head = tasks_store._parse_head

    def head(path, strict=False):
        if path == flaky and strict:
            raise OSError("read failed")
        return real_head(path, strict)
    monkeypatch.setattr(tasks_store, "_parse_head", head)

    tasks_mod.warm()
    tasks_mod._reindex_thread.join(10)

    assert flaky not in tasks_store._HEAD_CACHE and flaky not in tasks_mod._SCAN
    assert tasks_index.save(tasks_mod._SCAN, tasks_mod._BUILD_LOCK) == 15
    # ...and the next build reads the head it could not bank.
    rows = {r["key"]: r for r in tasks_mod._task_rows()}
    assert rows["sess-05"]["project"] == "/home/me/proj"


def test_nothing_lasting_is_decided_off_an_adopted_fact(projects_dir, state_dir,
                                                         tmp_path, monkeypatch):
    """A listing may be drawn from an adopted record; a filing waits."""
    from fused_render import tasks_index

    monkeypatch.setattr(tasks_mod, "ARCHIVE_MISSING_FOLDERS", True)
    gone = tmp_path / "gone"
    path = str(_write_transcript(projects_dir, "sess-gone", str(gone), [
        _user("see https://github.com/acme/app/pull/12", 1_700_000_000.0),
        _assistant("done", 1_700_000_010.0),
    ]))
    os.utime(path, (1_700_000_100, 1_700_000_100))
    recorded = []
    monkeypatch.setattr(tasks_store, "record_prs",
                        lambda sid, prs: recorded.append(sid) or prs)

    from fused_render.shell import prefs as shell_prefs
    titled = []
    monkeypatch.setattr(shell_prefs, "task_summary_titles_enabled", lambda: True)
    monkeypatch.setattr(tasks_mod, "_title_candidate",
                        lambda task, *rest: titled.append(task["key"]))
    monkeypatch.setattr(tasks_mod, "_recap_feed", lambda *args, **kwargs: None)

    monkeypatch.setattr(tasks_index, "_provisional", {path})
    row = tasks_mod._task_rows()[0]
    assert row["folder_missing"] is True and row["status"] != "archived"
    assert [pr["number"] for pr in row["prs"]] == [12] and recorded == []
    assert titled == []

    monkeypatch.setattr(tasks_index, "_provisional", set())
    row = tasks_mod._task_rows()[0]
    assert row["status"] == "archived" and recorded == ["sess-gone"]
    assert titled == ["sess-gone"]


def test_a_waiter_stops_waiting_when_the_builder_is_switched_off(monkeypatch):
    monkeypatch.setattr(tasks_mod, "_builder_on", True)
    result = {}
    waiter = threading.Thread(
        target=lambda: result.setdefault("snap", tasks_mod._await_snapshot(1, 30.0)))
    waiter.start()
    with tasks_mod._SNAP_COND:
        monkeypatch.setattr(tasks_mod, "_builder_on", False)
        tasks_mod._SNAP_COND.notify_all()
    waiter.join(10)
    assert not waiter.is_alive() and result["snap"] is None


def test_with_no_thread_to_read_them_again_the_adopted_facts_are_dropped(
        projects_dir, state_dir, monkeypatch):
    from fused_render import tasks_index

    paths = [str(p) for p in _sixteen(projects_dir)]
    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: "a" * 16)
    tasks_mod.warm()
    tasks_mod.reset_cache()
    monkeypatch.setattr(tasks_index, "_fingerprint", lambda: "b" * 16)
    tasks_index.seed(tasks_mod._SCAN, tasks_mod._BUILD_LOCK)
    assert len(tasks_index.provisional()) == 16

    class NoThread:
        def __init__(self, *args, **kwargs):
            pass

        def start(self):
            raise RuntimeError("can't start new thread")

    with monkeypatch.context() as patch:
        patch.setattr(tasks_mod.threading, "Thread", NoThread)
        tasks_mod._start_reindex()

    assert tasks_index.provisional() == [] and tasks_mod._SCAN == {}
    assert not any(p in tasks_store._HEAD_CACHE for p in paths)
    # The next build reads every one of them itself.
    assert len(tasks_mod._task_rows()) == 16


def test_a_head_swapped_under_an_unlocked_reader_is_not_written_back(tmp_path, monkeypatch):
    """`head()` carries a cached head over to a transcript's new size; if
    `_reindex` swapped a re-derived head in between the read and that write,
    the adopted one must not go back over it."""
    path = str(tmp_path / "s.jsonl")
    adopted = (10, "/an/older/derivations/cwd", 1.0, "old prompt", "", None, True)
    fresh = (10, "/the/real/cwd", 1.0, "prompt", "", None, True)
    tasks_store._HEAD_CACHE[path] = adopted
    real_lock = tasks_store._HEAD_LOCK
    swapped = []

    class SwapJustBefore:
        """The swap, landing after the reader took `adopted` and before its write."""
        def __enter__(self):
            if not swapped:
                swapped.append(True)
                tasks_store._HEAD_CACHE[path] = fresh
            return real_lock.__enter__()

        def __exit__(self, *exc):
            return real_lock.__exit__(*exc)
    monkeypatch.setattr(tasks_store, "_HEAD_LOCK", SwapJustBefore())
    try:
        assert tasks_store.head(path, 25)[0] == "/the/real/cwd"
        assert tasks_store._HEAD_CACHE[path] == (25, *fresh[1:])
    finally:
        tasks_store._HEAD_CACHE.pop(path, None)
