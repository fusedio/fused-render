"""tasks_watch: the Tasks page's change signal, and the endpoint that serves it.

Everything runs against a tmp `~/.claude`: `tick()` is called by hand with files
this test writes, never the thread. The signals are exercised one at a time — a
registry file, a live transcript growing, a send's own "a turn started here"
mark — and then the long-poll endpoint over them.
"""
import json
import os
import threading
import time

import pytest
from fastapi.testclient import TestClient

from fused_render import tasks_store, tasks_watch
from fused_render.server import create_app
from fused_render.server.routers import claude_sessions as sessions_mod
from fused_render.server.routers import tasks as tasks_mod

SID = "11111111-1111-1111-1111-111111111111"
SID2 = "22222222-2222-2222-2222-222222222222"

# Captured at collection time, before the autouse `_no_tasks_watch_thread`
# fixture (conftest.py) replaces `tasks_watch.start` with a no-op for every
# test in the suite — the one place in this file that needs the REAL
# implementation back (B3's lazy-start test) grabs it from here rather than
# from `tasks_watch.start` at test-body time, which would already be the
# patched no-op.
_REAL_TASKS_WATCH_START = tasks_watch.start


@pytest.fixture(autouse=True)
def claude_home(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    root = tmp_path / "claude"
    (root / "projects" / "-proj").mkdir(parents=True)
    (root / "sessions").mkdir()
    monkeypatch.setattr(tasks_watch, "SESSIONS_DIR", str(root / "sessions"))
    monkeypatch.setattr(tasks_store, "PROJECTS_DIR", str(root / "projects"))
    state = tmp_path / "state"
    state.mkdir()
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(state))
    monkeypatch.setattr(sessions_mod, "STATE_DIR", str(state))
    tasks_mod.reset_cache()
    yield root
    tasks_mod.reset_cache()


def _transcript(root, sid, lines=1, cwd="/proj"):
    path = root / "projects" / "-proj" / f"{sid}.jsonl"
    with open(path, "a", encoding="utf-8") as f:
        for i in range(lines):
            f.write(json.dumps({
                "type": "user", "cwd": cwd,
                "timestamp": "2026-08-27T10:00:0%dZ" % (i % 10),
                "message": {"role": "user", "content": f"prompt {i}"},
            }) + "\n")
    return path


_STAMP = [time.time() + 10]


def _registry(root, sid, pid=None, status="busy", name="p"):
    row = {"pid": pid if pid is not None else os.getpid(), "sessionId": sid,
           "cwd": "/proj", "status": status, "updatedAt": 1787824059664}
    path = root / "sessions" / f"{name}.json"
    path.write_text(json.dumps(row), encoding="utf-8")
    # Two rewrites can land inside the filesystem mtime's granularity, and the
    # watcher would rightly see no change: stamp each write one whole second
    # later than the last.
    _STAMP[0] += 1
    os.utime(path, (_STAMP[0], _STAMP[0]))
    return path


def _later(seconds):
    """An event stamp strictly after every registry write AND every mark so
    far. `_STAMP` starts ten seconds ahead of collection, and a long suite run
    (CI) can outlive that lead — a mark stamped "now" would then read newer
    than an `_STAMP`-relative event."""
    return max(_STAMP[0], time.time()) + seconds


# ------------------------------------------------------------------ the tick

def test_first_tick_is_a_baseline(claude_home):
    _registry(claude_home, SID)
    assert tasks_watch.tick() == set()
    assert tasks_watch.generation() == 0


def test_registry_file_appearing_changing_and_going(claude_home):
    tasks_watch.tick()
    path = _registry(claude_home, SID, status="busy")
    assert tasks_watch.tick() == {SID}
    assert tasks_watch.live_from_registry(SID) == (True, 1787824059.664)
    _registry(claude_home, SID, status="idle")
    assert tasks_watch.tick() == {SID}
    assert tasks_watch.live_from_registry(SID) == (False, 1787824059.664)
    path.unlink()
    assert tasks_watch.tick() == {SID}
    assert tasks_watch.live_from_registry(SID) == (False, 0.0)  # departed: known idle


def test_a_departed_session_is_known_idle_until_its_transcript_moves(claude_home):
    tasks_watch.tick()
    path = _registry(claude_home, SID, status="busy")
    tasks_watch.tick()
    path.unlink()
    tasks_watch.tick()
    # No process: not running, however fresh the tail looks.
    assert tasks_watch.live_from_registry(SID, transcript_mtime=0.0) == (False, 0.0)
    assert tasks_watch.live_from_registry(SID) == (False, 0.0)
    # Something appended after the process left: no opinion, let the tail rule.
    assert tasks_watch.live_from_registry(SID, transcript_mtime=time.time() + 5) is None
    # It comes back: the departure is forgotten.
    _registry(claude_home, SID, status="busy")
    tasks_watch.tick()
    assert tasks_watch.live_from_registry(SID, transcript_mtime=0.0) == (True, 1787824059.664)
    # Never seen at all: no opinion.
    assert tasks_watch.live_from_registry(SID2) is None


def test_registry_row_with_dead_pid_is_not_live(claude_home):
    tasks_watch.tick()
    _registry(claude_home, SID, pid=2 ** 22 + 12345)  # nobody's pid
    tasks_watch.tick()
    assert tasks_watch.live_from_registry(SID) is None  # never held, never departed
    # And it is not re-read (and re-announced) every tick.
    assert tasks_watch.tick() == set()


def test_the_registry_answers_which_session_a_pid_is_holding(claude_home):
    """The reverse lookup the project queue needs to name a run that has not
    written its session down yet: the run dir carries the CLI's pid from the
    instant it spawns, and `sessions/<pid>.json` carries the id."""
    tasks_watch.reset()
    tasks_watch.tick()
    _registry(claude_home, SID, pid=os.getpid())
    tasks_watch.tick()
    assert tasks_watch.session_for_pid(os.getpid()) == SID
    assert tasks_watch.session_for_pid(str(os.getpid())) == SID
    assert tasks_watch.session_for_pid(2 ** 22 + 12345) == ""
    assert tasks_watch.session_for_pid("") == ""
    assert tasks_watch.session_for_pid("not-a-pid") == ""


def test_a_pid_is_looked_up_in_the_file_before_the_first_tick(claude_home):
    """A server seconds old has not ticked yet, and the answer is already on
    disk — the very file the tick would have read."""
    tasks_watch.reset()
    pid = os.getpid()
    (claude_home / "sessions" / f"{pid}.json").write_text(
        json.dumps({"pid": pid, "sessionId": SID2, "cwd": "/proj"}),
        encoding="utf-8")
    assert tasks_watch.session_for_pid(pid) == SID2


def test_a_registry_file_for_a_dead_pid_names_nobody(claude_home):
    """A crashed `claude` leaves its row behind; a pid nothing answers to is
    not a session, whatever the file says."""
    tasks_watch.reset()
    dead = 2 ** 22 + 12345
    (claude_home / "sessions" / f"{dead}.json").write_text(
        json.dumps({"pid": dead, "sessionId": SID2, "cwd": "/proj"}),
        encoding="utf-8")
    assert tasks_watch.session_for_pid(dead) == ""


def test_a_crashed_claude_is_noticed_without_its_file_changing(claude_home, monkeypatch):
    tasks_watch.tick()
    _registry(claude_home, SID, status="busy")
    tasks_watch.tick()
    assert tasks_watch.live_from_registry(SID) == (True, 1787824059.664)
    # The process dies; the file is left exactly as it was.
    monkeypatch.setattr(tasks_watch, "_pid_alive", lambda pid: False)
    assert tasks_watch.tick() == {SID}
    assert tasks_watch.live_from_registry(SID) == (False, 0.0)
    assert tasks_watch.tick() == set()  # said once


def test_changes_listing_does_not_prune_current_apps(claude_home, monkeypatch):
    from fused_render import current_apps
    calls = []
    monkeypatch.setattr(current_apps, "observe", lambda rows: calls.append(len(rows)))
    _transcript(claude_home, SID)
    _transcript(claude_home, SID2)
    with TestClient(create_app(str(claude_home))) as client:
        # Startup warms the listing on a thread (app.py `_startup_tasks_warm`),
        # and that warm is a full listing, so it tells the desk once too. Let it
        # finish before counting, or the count depends on a race.
        client.app.state.tasks_warm.join(10)
        assert calls == [2]
        gen = client.get("/api/tasks").json()["generation"]
        assert calls == [2, 2]
        tasks_watch.notify({SID})
        client.get(f"/api/tasks/changes?since={gen}&wait=0")
        assert calls == [2, 2]  # the partial listing told the desk nothing


def test_registry_row_without_status_has_no_opinion(claude_home):
    tasks_watch.tick()
    (claude_home / "sessions" / "p.json").write_text(
        json.dumps({"pid": os.getpid(), "sessionId": SID}), encoding="utf-8")
    tasks_watch.tick()
    assert tasks_watch.registry_row(SID) is not None
    assert tasks_watch.live_from_registry(SID) is None


def test_live_transcript_growth_is_news_and_dead_ones_are_not_watched(claude_home):
    live = _transcript(claude_home, SID)
    dead = _transcript(claude_home, SID2)
    _registry(claude_home, SID)
    tasks_watch.tick()
    _transcript(claude_home, SID2)  # nobody holds SID2: grows unseen
    assert tasks_watch.tick() == set()
    _transcript(claude_home, SID)
    assert tasks_watch.tick() == {SID}
    assert live.exists() and dead.exists()


def test_transcript_born_under_a_watched_session_is_news(claude_home):
    _registry(claude_home, SID)
    tasks_watch.tick()  # registry seen, no transcript yet
    _transcript(claude_home, SID)
    assert tasks_watch.tick() == {SID}


def test_notify_bumps_from_outside(claude_home):
    tasks_watch.tick()
    tasks_watch.notify({SID})
    assert tasks_watch.wait(0, 0) == (1, frozenset({SID}))


# ------------------------------------------------------------------ wait()

def test_wait_returns_union_since_and_full_when_too_far_back(monkeypatch):
    tasks_watch.tick()
    tasks_watch.notify({"a"})
    tasks_watch.notify({"b"})
    assert tasks_watch.wait(0, 0) == (2, frozenset({"a", "b"}))
    assert tasks_watch.wait(1, 0) == (2, frozenset({"b"}))
    assert tasks_watch.wait(2, 0.05) == (2, frozenset())  # timed out, nothing
    assert tasks_watch.wait(-1, 0) == (2, frozenset())  # handshake: here we are, no keys
    monkeypatch.setattr(tasks_watch, "RING", 2)
    for _ in range(3):
        tasks_watch.notify({"c"})
    # The deque was built at import with the real RING; emulate an overflow.
    while len(tasks_watch._changed) > 2:
        tasks_watch._changed.popleft()
    assert tasks_watch.wait(0, 0) == (5, None)


def test_notify_all_makes_every_waiter_reload_the_listing():
    """A folder move rewrites sessions the ring cannot name (2026-09-21): the
    answer is `None` — full reload — for any window that includes it, and a
    plain keyed union again once a client is past it."""
    tasks_watch.tick()
    tasks_watch.notify({"a"})
    tasks_watch.notify_all()
    tasks_watch.notify({"b"})
    assert tasks_watch.wait(0, 0) == (3, None)
    assert tasks_watch.wait(1, 0) == (3, None)
    assert tasks_watch.wait(2, 0) == (3, frozenset({"b"}))
    # …and the endpoint says so in the shape the client reloads on.
    with TestClient(create_app(os.getcwd())) as client:
        body = client.get("/api/tasks/changes?since=1&wait=0").json()
        # `seen` rides the full answer too (PR #2780); its content is not this
        # test's business.
        body.pop("seen", None)
        assert body == {"generation": 3, "full": True}


def test_wait_with_a_since_from_a_previous_process_asks_for_a_full_reload():
    tasks_watch.tick()
    tasks_watch.notify({"a"})
    assert tasks_watch.wait(99, 0) == (1, None)  # client ahead: reload now, no wait


def test_changes_names_the_pending_key_a_run_message_left_behind(claude_home, monkeypatch):
    from fused_render import schedule
    entry_id = "e1"
    entry = {"id": entry_id, "state": schedule.SENT, "session_id": SID,
             "created": "2026-08-27T09:00:00Z", "due": "2026-08-27T09:00:00Z",
             "target": "/proj", "message": "hi"}
    monkeypatch.setattr(schedule, "list_entries", lambda: [entry])
    monkeypatch.setattr(tasks_mod, "_entry_session", lambda e, by_id=None: SID)
    _transcript(claude_home, SID)
    with TestClient(create_app(str(claude_home))) as client:
        gen = client.get("/api/tasks").json()["generation"]
        tasks_watch.notify({SID})
        r = client.get(f"/api/tasks/changes?since={gen}&wait=0").json()
        assert [t["key"] for t in r["rows"]] == [SID]
        assert r["gone"] == [tasks_store.pending_key(entry_id)]


def test_wait_wakes_on_bump():
    tasks_watch.tick()
    out = {}

    def waiter():
        out["r"] = tasks_watch.wait(0, 5)

    t = threading.Thread(target=waiter)
    t.start()
    time.sleep(0.05)
    tasks_watch.notify({SID})
    t.join(2)
    assert out["r"] == (1, frozenset({SID}))


# -------------------------------------------------------------- the endpoint

def test_changes_endpoint_returns_only_the_moved_rows(claude_home):
    _transcript(claude_home, SID)
    _transcript(claude_home, SID2)
    with TestClient(create_app(str(claude_home))) as client:
        full = client.get("/api/tasks").json()
        assert {t["key"] for t in full["tasks"]} == {SID, SID2}
        gen = full["generation"]
        tasks_watch.notify({SID})
        r = client.get(f"/api/tasks/changes?since={gen}&wait=0").json()
        assert r["generation"] == gen + 1
        assert [t["key"] for t in r["rows"]] == [SID]
        assert r["gone"] == []
        # ...and the drafts half of the same answer: the key that moved holds
        # no draft, so it is reported gone rather than left unmentioned (see
        # `routers/tasks._draft_changes` — this list is noisy by construction).
        assert r["drafts"] == {"changed": [], "gone": [SID]}
        # Nothing since: an empty answer, same generation.
        # (`seen` is the sidebar's seen map, riding every answer: none yet.)
        empty = {"generation": gen + 1, "rows": [], "gone": [],
                 "drafts": {"changed": [], "gone": []}, "seen": {}}
        r = client.get(f"/api/tasks/changes?since={gen + 1}&wait=0").json()
        assert r == empty
        # Handshake: the generation, nothing else, no wait.
        r = client.get("/api/tasks/changes?since=-1&wait=0").json()
        assert r == empty


def test_the_listing_reads_in_progress_again_when_the_cli_reopens_a_turn(
        claude_home):
    """T329, end to end on the server side: the host's `turn_ended` turns a
    busy-row session Done; the CLI then wakes itself for a hand-back and the
    row is never rewritten; the host's `turn_started` is what puts the task
    back In Progress, and the next end makes it Done again."""
    tasks_watch.reset()
    _transcript(claude_home, SID)
    _registry(claude_home, SID, status="busy")
    tasks_watch.tick()
    with TestClient(create_app(str(claude_home))) as client:
        def status():
            rows = client.get("/api/tasks").json()["tasks"]
            return {t["key"]: t for t in rows}[SID]["status"]

        def event(kind, at):
            r = client.post("/api/tasks/queue/event", headers={"X-Fused": "1"},
                            json={"kind": kind, "run_id": "r1", "session_id": SID,
                                  "at": at, "pid": os.getpid()})
            assert r.status_code == 200, r.text

        assert status() == "in_progress"
        event("turn_ended", _later(5))
        assert status() == "done"
        event("turn_started", _later(6))
        assert status() == "in_progress"
        event("turn_ended", _later(7))
        assert status() == "done"


def test_changes_endpoint_reports_a_deleted_task_as_gone(claude_home):
    _transcript(claude_home, SID)
    with TestClient(create_app(str(claude_home))) as client:
        gen = client.get("/api/tasks").json()["generation"]
        assert client.post("/api/tasks/delete", headers={"X-Fused": "1"}, json={"key": SID}).json()["ok"]
        r = client.get(f"/api/tasks/changes?since={gen}&wait=0").json()
        assert r["rows"] == []
        assert r["gone"] == [SID]


def test_registry_status_decides_the_running_badge(claude_home):
    _transcript(claude_home, SID)  # timestamps in 2026: the tail says idle
    _registry(claude_home, SID, status="busy")
    tasks_watch.tick()
    with TestClient(create_app(str(claude_home))) as client:
        row = client.get("/api/tasks").json()["tasks"][0]
        assert row["live"] is True
        _registry(claude_home, SID, status="idle")
        tasks_watch.tick()
        row = client.get("/api/tasks").json()["tasks"][0]
        assert row["live"] is False


# ------------------------------------------------- the send's own running mark

def test_mark_running_announces_at_once_and_expires_by_itself(claude_home):
    tasks_watch.tick()
    tasks_watch.mark_running(SID, ttl_sec=60)
    assert tasks_watch.is_marked_running(SID)
    # The send is news the instant it is made: no tick in between.
    assert tasks_watch.wait(0, 0) == (1, frozenset({SID}))
    assert tasks_watch.tick() == set()  # nothing on disk moved
    # The window closing is news too — no byte on disk records it — and it is
    # said exactly once.
    tasks_watch._marks[SID]["until"] = time.time() - 1
    assert tasks_watch.tick() == {SID}
    assert not tasks_watch.is_marked_running(SID)
    assert tasks_watch.tick() == set()
    assert tasks_watch.is_marked_running("") is False
    tasks_watch.mark_running("")  # no id, no mark, no bump
    assert tasks_watch.wait(2, 0) == (2, frozenset())


def test_a_marked_send_reads_live_until_the_registry_disagrees(claude_home):
    """`claude -p` publishes its registry row two to four seconds after the
    send, so the listing called our own turns done for their first seconds
    (Akshil, 2026-09-15). The send's mark is the floor under that window; only
    a registry that says `busy` outranks it."""
    _transcript(claude_home, SID)  # rows stamped 2026: the tail rule says idle
    tasks_watch.tick()
    with TestClient(create_app(str(claude_home))) as client:
        was = client.get("/api/tasks").json()["tasks"][0]
        assert (was["live"], was["status"]) == (False, "done")

        tasks_watch.mark_running(SID, ttl_sec=60)
        now = client.get("/api/tasks").json()["tasks"][0]
        assert (now["live"], now["status"]) == (True, "in_progress")

        # A stale `idle` row from the turn before does NOT settle the row while
        # the mark is alive — that is the exact shape the bug wore.
        _registry(claude_home, SID, status="idle")
        tasks_watch.tick()
        assert client.get("/api/tasks").json()["tasks"][0]["live"] is True

        # `busy` is the same answer from a better source, and it outlives the
        # mark: the row stays live once the window closes.
        _registry(claude_home, SID, status="busy")
        tasks_watch.tick()
        tasks_watch._marks.pop(SID, None)
        assert client.get("/api/tasks").json()["tasks"][0]["live"] is True

        # …and with the mark gone, `idle` is authoritative again.
        _registry(claude_home, SID, status="idle")
        tasks_watch.tick()
        assert client.get("/api/tasks").json()["tasks"][0]["live"] is False


def test_running_endpoint_marks_the_session_and_wakes_the_long_poll(claude_home):
    _transcript(claude_home, SID)
    with TestClient(create_app(str(claude_home))) as client:
        gen = client.get("/api/tasks").json()["generation"]
        assert client.post("/api/tasks/running", headers={"X-Fused": "1"}, json={"session_id": SID}).json() == {
            "ok": True, "session_id": SID}
        r = client.get(f"/api/tasks/changes?since={gen}&wait=0").json()
        assert [t["key"] for t in r["rows"]] == [SID]
        # THE WHOLE POINT: the row the poll hands back already wears the lane,
        # not just the flag under it.
        assert r["rows"][0]["live"] is True
        assert r["rows"][0]["status"] == "in_progress"
        assert client.post("/api/tasks/running", headers={"X-Fused": "1"}, json={"session_id": "  "}).status_code == 400


# ------------------------------------------------ the turn ENDING, said aloud

def test_mark_idle_retires_the_mark_and_announces_it(claude_home):
    """The other half of the send. A mark is a fifteen-second floor, and a turn
    that ends in three seconds spends the other twelve wearing a running ring
    nothing on disk contradicts fast enough — so the page that sent it says
    when it ended, the same way it said when it started."""
    tasks_watch.tick()
    tasks_watch.mark_running(SID, ttl_sec=60)
    assert tasks_watch.is_marked_running(SID)
    gen, _keys = tasks_watch.wait(0, 0)

    tasks_watch.mark_idle(SID)
    assert not tasks_watch.is_marked_running(SID)
    # News at once, like the mark: no tick in between, and nothing left for the
    # next tick to expire.
    assert tasks_watch.wait(gen, 0) == (gen + 1, frozenset({SID}))
    assert tasks_watch.tick() == set()

    # A send after a stand-down is a new turn.
    tasks_watch.mark_running(SID, ttl_sec=60)
    assert tasks_watch.is_marked_running(SID)

    gen2 = tasks_watch.generation()
    tasks_watch.mark_idle("")  # no id, no stand-down, no bump
    assert tasks_watch.generation() == gen2


def test_last_idle_turn_is_capped_so_it_cannot_grow_forever(claude_home):
    """Nothing ever pops a `_last_idle_turn` entry outright — a session can
    always send one more `mark_running` to race against it — so without a cap
    it would keep one float per session ever seen for the server's whole
    lifetime (bugbot #4019069906). `_expire_marks` (run every `tick`) evicts
    anything old enough that nothing could still plausibly be racing against
    it."""
    now_ms = time.time() * 1000.0
    tasks_watch.mark_idle(SID, turn=now_ms)
    assert SID in tasks_watch._last_idle_turn

    # Still fresh: an expire pass leaves it alone.
    tasks_watch._expire_marks(time.time())
    assert SID in tasks_watch._last_idle_turn

    # Old enough that nothing could still be racing against it.
    tasks_watch._last_idle_turn[SID] = (
        now_ms - tasks_watch._LAST_IDLE_TURN_TTL_SEC * 1000.0 - 1000.0
    )
    tasks_watch._expire_marks(time.time())
    assert SID not in tasks_watch._last_idle_turn


def test_the_registry_going_idle_after_busy_retires_the_mark(claude_home):
    """The safety net for a turn this app did not send, or a page that closed
    before it could say the turn ended: a registry row that was `busy` and is
    now not, AFTER the mark was placed, has said everything the mark was
    standing in for."""
    _transcript(claude_home, SID)
    tasks_watch.tick()
    tasks_watch.mark_running(SID, ttl_sec=60)
    _registry(claude_home, SID, status="busy")
    tasks_watch.tick()
    assert tasks_watch.is_marked_running(SID), "busy corroborates the mark"
    _registry(claude_home, SID, status="idle")
    assert SID in tasks_watch.tick()
    assert not tasks_watch.is_marked_running(SID)


def test_an_older_turns_row_departing_does_not_retire_a_fresh_mark(claude_home):
    """The flicker this rule must not cause. The previous turn's `claude -p` is
    still being reaped when the next send lands — its row goes away AFTER the
    new mark, and it was never busy on this mark's watch, so it has nothing to
    say about it."""
    _transcript(claude_home, SID)
    _registry(claude_home, SID, status="busy")
    tasks_watch.tick()
    _registry(claude_home, SID, status="idle")
    tasks_watch.tick()
    # …now the user sends again, before the new process has published anything.
    tasks_watch.mark_running(SID, ttl_sec=60)
    os.remove(os.path.join(tasks_watch.SESSIONS_DIR, "p.json"))
    tasks_watch.tick()
    assert tasks_watch.is_marked_running(SID), "a stale row's exit is not news"


# --------------------------------------- running and idle can race (bugbot #1163)

def test_a_running_mark_that_loses_the_race_to_its_own_idle_is_ignored(claude_home):
    """`noteTurnRunning` and `noteTurnIdle` are two independent fetches — nothing
    here orders their arrival — so a short turn's idle POST can reach the
    server before its own running POST does. Without the `turn` check that late
    running mark would read as a FRESH send and clear the stand-down `mark_idle`
    just made, leaving the row `in_progress` for the rest of `MARK_TTL_SEC`: the
    exact leftover ring `mark_idle` exists to prevent."""
    tasks_watch.mark_running(SID, ttl_sec=60, turn=100)
    assert tasks_watch.is_marked_running(SID)

    tasks_watch.mark_idle(SID, turn=200)
    assert not tasks_watch.is_marked_running(SID)

    # The running POST for THAT SAME turn (turn=100) finally lands, having lost
    # the race to the idle POST (turn=200) that already closed it. Its turn is
    # not newer than the idle it trails, so it is dropped whole: no mark, no
    # bump — the row stays idle.
    gen = tasks_watch.generation()
    tasks_watch.mark_running(SID, ttl_sec=60, turn=100)
    assert not tasks_watch.is_marked_running(SID)
    assert tasks_watch.generation() == gen, "a stale running mark must not bump"

    # A running mark for turn 200 itself — the idle's own value — is just as
    # stale (a turn already reported ended cannot also be reported starting).
    tasks_watch.mark_running(SID, ttl_sec=60, turn=200)
    assert not tasks_watch.is_marked_running(SID)

    # A GENUINELY NEW turn (a `turn` newer than the idle it follows) is not
    # stale, and marks running exactly as it would have with no `turn` at all.
    tasks_watch.mark_running(SID, ttl_sec=60, turn=201)
    assert tasks_watch.is_marked_running(SID)


def test_stale_idle_does_not_retire_a_newer_turns_mark(claude_home):
    """The reverse shape of the race above (bugbot #1163, round two):
    `noteTurnIdle` now AWAITS its own seat's running POST before firing, which
    delays the stand-down rather than ordering it — a FOLLOW-UP turn's
    `mark_running` can still land first. Without the `_mark_turns` check,
    turn 1's late idle would retire turn 2's mark, and a row a NEWER turn is
    still driving would read `done` until the registry caught up."""
    _transcript(claude_home, SID)  # rows stamped 2026: the tail rule says idle
    tasks_watch.tick()
    with TestClient(create_app(str(claude_home))) as client:
        tasks_watch.mark_running(SID, ttl_sec=60, turn=1)
        tasks_watch.mark_running(SID, ttl_sec=60, turn=2)
        assert tasks_watch.is_marked_running(SID)

        # Turn 1's idle finally lands, having lost the race to turn 2's own
        # running POST. It must not touch turn 2's still-live mark.
        gen = tasks_watch.generation()
        tasks_watch.mark_idle(SID, turn=1)
        assert tasks_watch.is_marked_running(SID), "turn 2's mark must outlive turn 1's idle"
        assert tasks_watch.generation() == gen, "a stale idle must not bump"
        row = client.get("/api/tasks").json()["tasks"][0]
        assert (row["live"], row["status"]) == (True, "in_progress")

        # Turn 2's own idle is not stale against itself and retires the mark.
        tasks_watch.mark_idle(SID, turn=2)
        assert not tasks_watch.is_marked_running(SID)
        row = client.get("/api/tasks").json()["tasks"][0]
        assert (row["live"], row["status"]) == (False, "done")


# --------------------------------- the manager's own word: the TURN has ended

def test_mark_turn_ended_retires_the_mark_and_outranks_a_stale_busy_row(claude_home):
    """The queue manager's word off `turn_ended`/`exited` (a `result` row it
    tailed) is sooner and more certain than anything this module infers on its
    own: a registry row already sitting at `busy` from BEFORE this call has
    nothing to say about a turn that has already ended."""
    tasks_watch.reset()
    tasks_watch.tick()
    tasks_watch.mark_running(SID, ttl_sec=60)
    _registry(claude_home, SID, status="busy")
    tasks_watch.tick()
    assert tasks_watch.is_marked_running(SID)
    assert tasks_watch.live_from_registry(SID) == (True, 1787824059.664)

    gen = tasks_watch.generation()
    tasks_watch.mark_turn_ended(SID, "run-1")
    assert not tasks_watch.is_marked_running(SID)
    # Announced at once, like every other write here — no tick in between.
    assert tasks_watch.wait(gen, 0) == (gen + 1, frozenset({SID}))

    # `_registry()` above deliberately stamps its files ahead of real time (see
    # its own comment — it is dodging the clock's granularity across rapid
    # successive writes, not modelling a real clock), so the real
    # `mark_turn_ended` call just above almost certainly landed at a `time.time()`
    # BEFORE that stamp. Pin the ended stamp to what it would be on a real
    # machine — strictly after the row it must outrank — so this test is about
    # the ordering rule and not a race against that fixture's own trick.
    tasks_watch._ended[SID] = tasks_watch._registry_mtime[SID] + 1.0
    assert tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID) == (False, 1787824059.664)


def test_a_registry_row_rewritten_busy_after_the_end_stamp_re_enables(claude_home):
    """Only a REWRITE after the manager's word counts as new information — a
    genuinely later turn started on the same session."""
    tasks_watch.reset()
    tasks_watch._registry[SID] = {"pid": 1, "sessionId": SID, "status": "busy",
                                  "updatedAt": 1787824059664}
    tasks_watch._registry_mtime[SID] = 1000.0
    tasks_watch.mark_turn_ended(SID)
    assert tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID)[0] is False

    ended_at = tasks_watch._ended[SID]
    tasks_watch._registry_mtime[SID] = ended_at + 5.0
    assert not tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID) == (True, 1787824059.664)


def test_an_older_or_equal_registry_mtime_does_not_re_enable(claude_home):
    """The SAME turn's row, re-read unchanged or re-asserting the same status
    with no fresh write behind it, must not resurrect the ended stamp."""
    tasks_watch.reset()
    tasks_watch._registry[SID] = {"pid": 1, "sessionId": SID, "status": "busy",
                                  "updatedAt": 1787824059664}
    tasks_watch._registry_mtime[SID] = 1000.0
    tasks_watch.mark_turn_ended(SID)
    ended_at = tasks_watch._ended[SID]

    tasks_watch._registry_mtime[SID] = ended_at  # equal: not a rewrite
    assert tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID)[0] is False

    tasks_watch._registry_mtime[SID] = ended_at - 1.0  # older still
    assert tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID)[0] is False


# ------------------------- bugbot: ended mark clobbers overlapping turns


def test_a_newer_marks_own_turn_survives_an_older_turns_ended_event(claude_home):
    """A follow-up's `mark_running` (a NEWER turn) can land before an OLDER
    turn's `turn_ended` event does — the two are independent HTTP deliveries
    with no shared clock beyond the `at` each one carries. The newer mark must
    not be popped by news that, in truth, describes a turn before it."""
    tasks_watch.reset()
    tasks_watch.tick()
    t0 = time.time()
    tasks_watch.mark_running(SID, ttl_sec=60)  # the newer turn's own mark
    assert tasks_watch.is_marked_running(SID)

    # The OLDER turn's ended event, timestamped well before the mark above,
    # arrives late.
    gen = tasks_watch.generation()
    tasks_watch.mark_turn_ended(SID, "run-1", at=t0 - 5.0)
    assert tasks_watch.is_marked_running(SID), "the newer mark must survive"
    assert not tasks_watch.is_turn_ended(SID)
    assert tasks_watch.generation() == gen + 1, "still announced: `_ended` moved"


def test_a_registry_row_rewritten_busy_before_a_slow_ended_event_lands(claude_home):
    """The other overlap the bugbot named: the registry file itself was
    rewritten `busy` again — a genuinely later turn — strictly AFTER the
    moment the `turn_ended` event describes but before that (slower) HTTP
    request reaches this process. `is_turn_ended`'s own mtime check already
    guards this once `_ended` is stamped to the EVENT's `at` instead of
    arrival time; this pins the ordering down end to end."""
    tasks_watch.reset()
    tasks_watch._registry[SID] = {"pid": 1, "sessionId": SID, "status": "busy",
                                  "updatedAt": 1787824059664}
    t0 = time.time()
    tasks_watch._registry_mtime[SID] = t0 + 0.5  # rewritten AFTER the turn ended
    tasks_watch.mark_turn_ended(SID, at=t0)
    assert not tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID) == (True, 1787824059.664)


def test_the_plain_case_still_ends(claude_home):
    """No overlap at all: the mark predates the ended event, no fresher
    registry row exists, and the turn reads ended, same as ever."""
    tasks_watch.reset()
    tasks_watch.tick()
    tasks_watch.mark_running(SID, ttl_sec=60)
    assert tasks_watch.is_marked_running(SID)

    tasks_watch.mark_turn_ended(SID, at=time.time() + 1.0)
    assert not tasks_watch.is_marked_running(SID)
    assert tasks_watch.is_turn_ended(SID)


def test_a_second_process_on_the_session_outlives_the_first_ones_exit(claude_home):
    """T134 (2026-10-13): a follow-up resumed the session in a SECOND `claude`
    while the first one's host idled toward its reap. The first exiting is not
    the session departing — the live run read `done` for the rest of its turn,
    and only opening the chat (a fresh mark) brought the ring back."""
    tasks_watch.reset()
    tasks_watch.tick()
    old = _registry(claude_home, SID, pid=os.getppid(), status="idle", name="old")
    _registry(claude_home, SID, status="busy", name="new")
    tasks_watch.tick()
    assert tasks_watch.registry_row(SID)["status"] == "busy"
    # The idle one rewriting itself later does not outvote the running one.
    _registry(claude_home, SID, pid=os.getppid(), status="idle", name="old")
    tasks_watch.tick()
    assert tasks_watch.registry_row(SID)["status"] == "busy"
    assert tasks_watch.session_for_pid(os.getppid()) == SID
    old.unlink()
    tasks_watch.tick()
    assert tasks_watch.live_from_registry(SID, transcript_mtime=0.0) == (True, 1787824059.664)
    assert tasks_watch.session_for_pid(os.getpid()) == SID


def test_an_ended_event_from_another_process_on_the_session_is_not_this_turns(
        claude_home):
    """The same overlap, told by the session host: the old host's `exited`
    lands after the new run's `busy` row was written, so no rewrite will ever
    be newer than the stamp. Scoped to its pid, it says nothing about the run
    that is still going — nor about that run's send mark. Its file is already
    gone by then; the pid is still known to have held the session."""
    tasks_watch.reset()
    tasks_watch.tick()
    old = _registry(claude_home, SID, pid=os.getppid(), status="idle", name="old")
    _registry(claude_home, SID, status="busy", name="new")
    tasks_watch.tick()
    old.unlink()
    tasks_watch.tick()
    tasks_watch.mark_running(SID, ttl_sec=60)
    tasks_watch.mark_turn_ended(SID, "run-old", at=_later(5), pid=os.getppid())
    assert not tasks_watch.is_turn_ended(SID)
    assert tasks_watch.is_marked_running(SID)
    assert tasks_watch.live_from_registry(SID)[0] is True
    # The live process's own end still ends it…
    tasks_watch.mark_turn_ended(SID, "run-new", at=_later(6), pid=os.getpid())
    assert tasks_watch.is_turn_ended(SID)
    assert not tasks_watch.is_marked_running(SID)
    # …and a later foreign event cannot overwrite that stamp while the row lags.
    tasks_watch.mark_turn_ended(SID, "run-old", at=_later(7), pid=os.getppid())
    assert tasks_watch.is_turn_ended(SID)


def test_the_newer_of_two_busy_processes_ending_leaves_the_older_running(
        claude_home):
    """Bugbot, PR #1642: both processes on the session busy, the newer (the
    standing row) finishes first. Its own scoped stamp must not end a session
    another process is still working in."""
    tasks_watch.reset()
    tasks_watch.tick()
    _registry(claude_home, SID, pid=os.getppid(), status="busy", name="old")
    _registry(claude_home, SID, status="busy", name="new")
    tasks_watch.tick()
    assert str(tasks_watch.registry_row(SID)["pid"]) == str(os.getpid())
    tasks_watch.mark_turn_ended(SID, "run-new", at=_later(5), pid=os.getpid())
    assert not tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID)[0] is True


def test_an_ended_event_from_a_pid_whose_file_the_watcher_has_not_read_is_scoped(
        claude_home):
    """CodeRabbit, PR #1642: the new process has written its registry file but
    no tick has read it yet. Its pid is looked up in the file, so its end is
    scoped to it and cannot end the older process still busy on the session."""
    tasks_watch.reset()
    tasks_watch.tick()
    _registry(claude_home, SID, pid=os.getppid(), status="busy", name="old")
    tasks_watch.tick()
    # Named `<pid>.json`, as Claude Code names it — the direct lookup reads that.
    _registry(claude_home, SID, status="busy", name=str(os.getpid()))  # not ticked
    tasks_watch.mark_turn_ended(SID, "run-new", at=_later(5), pid=os.getpid())
    assert not tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID)[0] is True


def test_a_late_exit_from_a_pid_forgotten_in_the_respawn_gap_stays_scoped(
        claude_home):
    """Akshil's recording, 2026-10-21: a follow-up that RESPAWNS the CLI
    (`agent._send`, changed effort) kills the old process, and for a few
    hundred ms the session holds no registry file at all. A tick in that gap
    settles it departed and forgets its pids; the new process then writes
    `busy`; and only THEN does the old host's `exited` arrive, naming a pid
    nobody knows any more. Unscoped, it stamped the session ended past the
    new row's write and popped the send mark — Done for the whole turn, in
    4 of 9 runs. The departed pids are kept a while for exactly this event."""
    tasks_watch.reset()
    tasks_watch.tick()
    old = _registry(claude_home, SID, pid=os.getppid(), status="busy", name="old")
    tasks_watch.tick()
    old.unlink()
    tasks_watch.tick()                      # the gap: departed, pids forgotten
    assert tasks_watch.registry_row(SID) is None
    _registry(claude_home, SID, status="busy", name="new")
    tasks_watch.tick()
    tasks_watch.mark_running(SID, ttl_sec=60)
    tasks_watch.mark_turn_ended(SID, "run-old", at=_later(5), pid=os.getppid())
    assert not tasks_watch.is_turn_ended(SID)
    assert tasks_watch.is_marked_running(SID)
    assert tasks_watch.live_from_registry(SID)[0] is True
    # The new process's own end still ends it.
    tasks_watch.mark_turn_ended(SID, "run-new", at=_later(6), pid=os.getpid())
    assert tasks_watch.is_turn_ended(SID)


def test_a_late_reopen_from_a_pid_forgotten_in_the_respawn_gap_stays_scoped(
        claude_home):
    """The same gap, the other event: a `turn_started` the old host posts
    late must not count as the session reopening either."""
    tasks_watch.reset()
    tasks_watch.tick()
    old = _registry(claude_home, SID, pid=os.getppid(), status="busy", name="old")
    tasks_watch.tick()
    old.unlink()
    tasks_watch.tick()
    new = _registry(claude_home, SID, status="busy", name="new")
    tasks_watch.tick()
    tasks_watch.mark_turn_ended(SID, "run-new", at=_later(5), pid=os.getpid())
    tasks_watch.mark_turn_started(SID, "run-old", at=_later(6), pid=os.getppid())
    assert tasks_watch.is_turn_ended(SID)
    # …nor when the new process departs in turn: only ITS stamps fold into
    # the session's own, so the dead process's late start cannot reopen a
    # session nothing holds any more (CodeRabbit, PR #1829).
    new.unlink()
    tasks_watch.tick()
    assert tasks_watch.registry_row(SID) is None
    assert tasks_watch.is_turn_ended(SID)


def test_a_late_exit_landing_before_the_new_row_is_read_keeps_the_send_mark(
        claude_home):
    """The same gap, one tick earlier: the old host's `exited` arrives while
    the session still holds NO row (the new process's file is written but
    not yet ticked). The send mark is the new turn's only floor then, and a
    dead process's end must not pop it."""
    tasks_watch.reset()
    tasks_watch.tick()
    old = _registry(claude_home, SID, pid=os.getppid(), status="busy", name="old")
    tasks_watch.tick()
    old.unlink()
    tasks_watch.tick()
    assert tasks_watch.registry_row(SID) is None
    tasks_watch.mark_running(SID, ttl_sec=60)
    tasks_watch.mark_turn_ended(SID, "run-old", at=_later(5), pid=os.getppid())
    assert tasks_watch.is_marked_running(SID)
    assert not tasks_watch.is_turn_ended(SID)
    _registry(claude_home, SID, status="busy", name="new")
    tasks_watch.tick()
    assert not tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID)[0] is True


def test_a_former_pids_late_end_still_ends_a_run_whose_host_never_reported(
        claude_home):
    """The other half of the fold rule: ENDS fold from every pid. A respawned
    run whose host died without posting its own end departs, and the end the
    process before it reported late is what says the session is over —
    both while the session holds no row and after the fold."""
    tasks_watch.reset()
    tasks_watch.tick()
    old = _registry(claude_home, SID, pid=os.getppid(), status="busy", name="old")
    tasks_watch.tick()
    old.unlink()
    tasks_watch.tick()
    new = _registry(claude_home, SID, status="busy", name="new")
    tasks_watch.tick()
    tasks_watch.mark_turn_ended(SID, "run-old", at=_later(5), pid=os.getppid())
    assert not tasks_watch.is_turn_ended(SID)
    new.unlink()
    tasks_watch.tick()
    assert tasks_watch.registry_row(SID) is None
    assert tasks_watch.is_turn_ended(SID)


def test_each_forgotten_pid_keeps_its_own_clock(claude_home):
    """CodeRabbit, PR #1829: a session that respawns again inside the window
    adds its newest pid without renewing the oldest one."""
    tasks_watch.reset()
    tasks_watch.tick()
    old = _registry(claude_home, SID, pid=os.getppid(), status="busy", name="old")
    tasks_watch.tick()
    old.unlink()
    tasks_watch.tick()
    with tasks_watch._cond:
        tasks_watch._former_pids[SID][str(os.getppid())] -= tasks_watch._FORMER_PIDS_TTL_SEC / 2
    newer = _registry(claude_home, SID, status="busy", name="new")
    tasks_watch.tick()
    newer.unlink()
    tasks_watch.tick()
    assert set(tasks_watch._former_pids[SID]) == {str(os.getppid()), str(os.getpid())}
    tasks_watch._expire_marks(time.time() + tasks_watch._FORMER_PIDS_TTL_SEC / 2 + 1.0)
    assert set(tasks_watch._former_pids[SID]) == {str(os.getpid())}


def test_forgotten_pids_are_let_go_once_no_late_event_can_arrive(claude_home):
    tasks_watch.reset()
    tasks_watch.tick()
    old = _registry(claude_home, SID, pid=os.getppid(), status="busy", name="old")
    tasks_watch.tick()
    old.unlink()
    tasks_watch.tick()
    assert SID in tasks_watch._former_pids
    # A late event filed a per-pid stamp on the departed session…
    tasks_watch.mark_turn_ended(SID, "run-old", at=_later(5), pid=os.getppid())
    assert SID in tasks_watch._ended_by_pid
    tasks_watch._expire_marks(time.time() + tasks_watch._FORMER_PIDS_TTL_SEC + 1.0)
    assert SID not in tasks_watch._former_pids
    # …and it goes with the pids, so nothing grows per late exit.
    assert SID not in tasks_watch._ended_by_pid


def test_an_ended_event_from_a_pid_the_registry_never_showed_stays_unscoped(
        claude_home):
    """A launcher shim: the host's `cli.pid` is not the pid Claude Code
    registers. A pid with no registry file on the session cannot be scoped,
    so the event ends the turn exactly as an unscoped one always did."""
    tasks_watch.reset()
    tasks_watch.tick()
    _registry(claude_home, SID, status="busy", name="new")
    tasks_watch.tick()
    tasks_watch.mark_running(SID, ttl_sec=60)
    tasks_watch.mark_turn_ended(SID, "run-1", at=_later(5), pid=2 ** 22 + 777)
    assert tasks_watch.is_turn_ended(SID)
    assert not tasks_watch.is_marked_running(SID)


# ------------------------------------ the turn the CLI reopens by itself (T329)

def test_a_turn_the_cli_reopens_by_itself_reads_running_again(claude_home):
    """T329 (Akshil, 2026-10-20): a subagent hand-back lands after the
    `result` row and the CLI opens another turn on its own — no page send (so
    no mark), and with background jobs still going no rewrite of its `busy`
    registry row either. The host's `turn_ended` went on outranking that row
    for the whole of the next turn, and the listing read Done while the chat
    said Brewing. The host's `turn_started` is the matching fact."""
    tasks_watch.reset()
    tasks_watch.tick()
    _registry(claude_home, SID, status="busy")
    tasks_watch.tick()
    tasks_watch.mark_turn_ended(SID, "run-1", at=_later(5), pid=os.getpid())
    assert tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID)[0] is False
    # The CLI wakes itself: turn rows after the result row, nothing else moves.
    tasks_watch.mark_turn_started(SID, "run-1", at=_later(6), pid=os.getpid())
    assert not tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID)[0] is True
    # …and that turn's own end ends it again.
    tasks_watch.mark_turn_ended(SID, "run-1", at=_later(7), pid=os.getpid())
    assert tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID)[0] is False


@pytest.mark.parametrize("status", ["idle", "waiting"])
def test_a_turn_started_never_outranks_a_row_the_cli_itself_calls_not_running(
        claude_home, status):
    """A counterweight to an end, never a verdict of its own: the host's
    reopen rule has misread stray rows before, and a start that could outrank
    an `idle` row would pin the session In Progress with nothing left to
    clear it. The registry has to say busy; this only stops an older end from
    overruling it."""
    tasks_watch.reset()
    tasks_watch.tick()
    _registry(claude_home, SID, status=status)
    tasks_watch.tick()
    assert tasks_watch.live_from_registry(SID)[0] is False
    tasks_watch.mark_turn_started(SID, "run-1", at=_later(5), pid=os.getpid())
    assert tasks_watch.live_from_registry(SID)[0] is False
    assert not tasks_watch.is_turn_ended(SID)   # nothing ended, nothing to say
    tasks_watch.mark_turn_ended(SID, "run-1", at=_later(6), pid=os.getpid())
    assert tasks_watch.live_from_registry(SID)[0] is False


def test_a_false_reopen_on_a_busy_row_heals_when_the_cli_writes_idle(
        claude_home):
    """The worst a stray-row start can do: keep a busy row In Progress past
    its end. The CLI's own idle rewrite ends that, start stamp or no."""
    tasks_watch.reset()
    tasks_watch.tick()
    _registry(claude_home, SID, status="busy")
    tasks_watch.tick()
    tasks_watch.mark_turn_ended(SID, "run-1", at=_later(5), pid=os.getpid())
    tasks_watch.mark_turn_started(SID, "run-1", at=_later(6), pid=os.getpid())
    assert tasks_watch.live_from_registry(SID)[0] is True
    _registry(claude_home, SID, status="idle")
    tasks_watch.tick()
    assert tasks_watch.live_from_registry(SID)[0] is False


def test_a_busy_rewrite_after_a_start_keeps_the_next_end_in_charge(claude_home):
    """The tick drops an end stamp a later busy rewrite has overtaken; the
    start stamp it leaves behind must not stop the NEXT end from ending the
    turn."""
    tasks_watch.reset()
    tasks_watch.tick()
    _registry(claude_home, SID, status="busy")
    tasks_watch.tick()
    tasks_watch.mark_turn_ended(SID, "run-1", at=_later(5), pid=os.getpid())
    tasks_watch.mark_turn_started(SID, "run-1", at=_later(6), pid=os.getpid())
    _registry(claude_home, SID, status="busy")   # rewritten after both
    tasks_watch.tick()
    assert not tasks_watch.is_turn_ended(SID)
    tasks_watch.mark_turn_ended(SID, "run-1", at=_later(30), pid=os.getpid())
    assert tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID)[0] is False
    tasks_watch.reset()
    assert tasks_watch._reopened == {} and tasks_watch._reopened_by_pid == {}


def test_an_older_or_duplicate_turn_started_never_reopens_a_newer_end(
        claude_home):
    """Ordered by `at` like the ended stamps, and never backwards: the one
    retry a post can produce, or a start that lost the race to its own turn's
    end, cannot put a finished turn back In Progress."""
    tasks_watch.reset()
    tasks_watch.tick()
    _registry(claude_home, SID, status="busy")
    tasks_watch.tick()
    tasks_watch.mark_turn_started(SID, "run-1", at=_later(5), pid=os.getpid())
    tasks_watch.mark_turn_ended(SID, "run-1", at=_later(6), pid=os.getpid())
    assert tasks_watch.is_turn_ended(SID)
    tasks_watch.mark_turn_started(SID, "run-1", at=_later(5), pid=os.getpid())
    assert tasks_watch.is_turn_ended(SID)
    tasks_watch.mark_turn_started(SID, "run-1", at=_later(4), pid=os.getpid())
    assert tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID)[0] is False


def test_a_turn_started_speaks_for_its_own_process(claude_home):
    """Scoped like the ended stamps: each process's start is weighed against
    that process's own end, and an unscoped start (a pid no registry file
    showed) speaks for the whole session, as an unscoped end does."""
    tasks_watch.reset()
    tasks_watch.tick()
    _registry(claude_home, SID, pid=os.getppid(), status="busy", name="old")
    _registry(claude_home, SID, status="busy", name="new")
    tasks_watch.tick()
    tasks_watch.mark_turn_ended(SID, "run-old", at=_later(5), pid=os.getppid())
    tasks_watch.mark_turn_ended(SID, "run-new", at=_later(6), pid=os.getpid())
    assert tasks_watch.is_turn_ended(SID)
    # The old process picks a turn back up: the session is at work again…
    tasks_watch.mark_turn_started(SID, "run-old", at=_later(7), pid=os.getppid())
    assert not tasks_watch.is_turn_ended(SID)
    # …and its end alone ends it, the new process's end already standing.
    tasks_watch.mark_turn_ended(SID, "run-old", at=_later(8), pid=os.getppid())
    assert tasks_watch.is_turn_ended(SID)
    # An unscoped start speaks for every process on the session.
    tasks_watch.mark_turn_started(SID, "run-?", at=_later(9), pid=2 ** 22 + 777)
    assert not tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID)[0] is True


def test_a_start_on_an_idle_sibling_does_not_cancel_the_standing_processes_end(
        claude_home):
    """CodeRabbit/Bugbot, PR #1780: two processes on one session, the old one
    idle, the new one busy with its end already recorded. A (false) start
    for the idle pid is not proof the session is open — the counterweight
    rule needs the row it lands on to be busy — so the new process's end
    stands and the row reads done."""
    tasks_watch.reset()
    tasks_watch.tick()
    _registry(claude_home, SID, pid=os.getppid(), status="idle", name="old")
    _registry(claude_home, SID, status="busy", name="new")
    tasks_watch.tick()
    tasks_watch.mark_turn_ended(SID, "run-new", at=_later(5), pid=os.getpid())
    assert tasks_watch.is_turn_ended(SID)
    tasks_watch.mark_turn_started(SID, "run-old", at=_later(6), pid=os.getppid())
    assert tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID)[0] is False
    # The busy process's own start is the one that counts.
    tasks_watch.mark_turn_started(SID, "run-new", at=_later(7), pid=os.getpid())
    assert not tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID)[0] is True


def test_a_scoped_start_survives_the_sessions_last_row_departing(claude_home):
    """When the only process's file goes, its per-pid stamps collapse into the
    session's own — both of them, keeping their order — so the departed
    session's row-less read (`_running_now`'s transcript tail) still knows
    which came last."""
    tasks_watch.reset()
    tasks_watch.tick()
    path = _registry(claude_home, SID, status="busy")
    tasks_watch.tick()
    tasks_watch.mark_turn_ended(SID, "run-1", at=_later(5), pid=os.getpid())
    tasks_watch.mark_turn_started(SID, "run-1", at=_later(6), pid=os.getpid())
    assert not tasks_watch.is_turn_ended(SID)
    path.unlink()
    tasks_watch.tick()
    assert not tasks_watch.is_turn_ended(SID)
    tasks_watch.mark_turn_ended(SID, "run-1", at=_later(7))
    assert tasks_watch.is_turn_ended(SID)


def _two_busy_processes(claude_home):
    """SID held by two live `claude`s, both busy: `os.getppid()` older,
    `os.getpid()` newer and standing. Returns the older one's file."""
    tasks_watch.reset()
    tasks_watch.tick()
    old = _registry(claude_home, SID, pid=os.getppid(), status="busy", name="old")
    _registry(claude_home, SID, status="busy", name="new")
    tasks_watch.tick()
    assert str(tasks_watch.registry_row(SID)["pid"]) == str(os.getpid())
    return old


def test_both_busy_processes_ending_ends_the_turn(claude_home):
    """CodeRabbit, PR #1642: both processes finish before either rewrites its
    `busy` file. Each end speaks for its own row, so once both are in, no row
    is left running — the later event must not leave the other's stale row
    reading busy."""
    _two_busy_processes(claude_home)
    tasks_watch.mark_turn_ended(SID, "run-new", at=_later(5), pid=os.getpid())
    assert not tasks_watch.is_turn_ended(SID)
    tasks_watch.mark_turn_ended(SID, "run-old", at=_later(6), pid=os.getppid())
    assert tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID)[0] is False


def test_the_older_busy_process_ending_is_kept_not_dropped(claude_home):
    """The older (non-standing) process ends first: its event is stored for
    its own row — the newer one is still working, and the send mark is the
    newer one's floor, so neither ends. When the newer one ends too, the turn
    is over without waiting for either file's rewrite."""
    _two_busy_processes(claude_home)
    tasks_watch.mark_running(SID, ttl_sec=60)
    at = _later(5)
    tasks_watch.mark_turn_ended(SID, "run-old", at=at, pid=os.getppid())
    assert tasks_watch._ended_by_pid[SID] == {str(os.getppid()): at}
    assert not tasks_watch.is_turn_ended(SID)
    assert tasks_watch.is_marked_running(SID)
    assert tasks_watch.live_from_registry(SID)[0] is True
    tasks_watch.mark_turn_ended(SID, "run-new", at=_later(6), pid=os.getpid())
    assert not tasks_watch.is_marked_running(SID)
    assert tasks_watch.is_turn_ended(SID)


def test_a_busy_rewrite_after_its_own_pids_end_reopens_the_turn(claude_home):
    """The mtime rule, per process: a file rewritten busy strictly after its
    own pid's stamp is a genuinely later turn — the stamp is dropped and the
    session reads running again."""
    old = _two_busy_processes(claude_home)
    tasks_watch.mark_turn_ended(SID, "run-new", at=_later(5), pid=os.getpid())
    tasks_watch.mark_turn_ended(SID, "run-old", at=_later(6), pid=os.getppid())
    assert tasks_watch.is_turn_ended(SID)
    stamp = tasks_watch._ended_by_pid[SID][str(os.getppid())]
    _registry(claude_home, SID, pid=os.getppid(), status="busy", name="old")
    os.utime(old, (stamp + 1, stamp + 1))
    tasks_watch.tick()
    assert str(os.getppid()) not in tasks_watch._ended_by_pid[SID]
    assert not tasks_watch.is_turn_ended(SID)
    assert tasks_watch.live_from_registry(SID)[0] is True


def test_per_pid_ends_outlive_the_session_departing(claude_home):
    """No process left to tell apart: the per-pid stamps fold into the
    session's own, so a departed session's turn still reads ended."""
    old = _two_busy_processes(claude_home)
    tasks_watch.mark_turn_ended(SID, "run-new", at=_later(5), pid=os.getpid())
    tasks_watch.mark_turn_ended(SID, "run-old", at=_later(6), pid=os.getppid())
    old.unlink()
    (claude_home / "sessions" / "new.json").unlink()
    tasks_watch.tick()
    assert SID not in tasks_watch._ended_by_pid
    assert tasks_watch.is_turn_ended(SID)


def test_an_older_or_duplicate_turn_ended_event_never_moves_ended_backwards(
        claude_home):
    """Idempotent: a retried POST, or an `exited` describing the same edge a
    `turn_ended` already reported, must change nothing — not the stamp, not
    the generation."""
    tasks_watch.reset()
    t0 = time.time()
    tasks_watch.mark_turn_ended(SID, at=t0)
    assert tasks_watch._ended[SID] == t0

    gen = tasks_watch.generation()
    tasks_watch.mark_turn_ended(SID, at=t0 - 5.0)  # an older duplicate/retry
    assert tasks_watch._ended[SID] == t0, "must not move backwards"
    assert tasks_watch.generation() == gen, "an ignored event must not bump"

    tasks_watch.mark_turn_ended(SID, at=t0)  # an exact duplicate
    assert tasks_watch._ended[SID] == t0
    assert tasks_watch.generation() == gen


def test_mark_turn_ended_with_no_at_falls_back_to_arrival_time(claude_home):
    """A caller with nothing better — an old host, or a plain unit test —
    keeps the pre-`at` behaviour: the call's own `time.time()`."""
    tasks_watch.reset()
    before = time.time()
    tasks_watch.mark_turn_ended(SID)
    after = time.time()
    assert before <= tasks_watch._ended[SID] <= after


# --------------------------------------------- the card rings the queue


class _CardAgent:
    """The parts of agent.py the card watch reads: where the runs live, and
    where a run keeps its cards."""

    def __init__(self, runs):
        self.RUNS = str(runs)

    def _perm_dir(self, run_dir):
        return os.path.join(run_dir, "perm")

    def _session_from_out(self, run_dir):
        return ""


@pytest.fixture()
def carded(tmp_path, monkeypatch):
    runs = tmp_path / "runs"
    run_dir = runs / "20260916-120000-abcdef"
    (run_dir / "perm").mkdir(parents=True)
    (run_dir / "meta.json").write_text(
        json.dumps({"file": "/proj", "resumed_from": "", "session_id": SID}),
        encoding="utf-8")
    monkeypatch.setattr(tasks_mod, "_agent_module", lambda: _CardAgent(runs))
    return run_dir


@pytest.fixture()
def rings(monkeypatch):
    """Every `schedule.wake` the tick fires. `_wake_schedule` imports the
    scheduler inside the call, so patching the module's attribute is enough."""
    from fused_render import schedule

    calls = []
    monkeypatch.setattr(schedule, "wake", lambda: calls.append(1))
    return calls


def test_a_card_rings_the_scheduler_instead_of_waiting_out_its_poll(
        claude_home, carded, rings):
    """Akshil's QA, 2026-09-16: a task queued behind a BLOCKED one took ~30s to
    start. A raised card parks the run, which frees the folder for whatever is
    queued behind it — but the only thing that knew was this loop, and it said
    nothing, so the queued task waited out the scheduler's 30-second poll.
    Answering the card is the same event in reverse."""
    tasks_watch.reset()
    _registry(claude_home, SID, status="busy")
    tasks_watch.tick()
    assert rings == [], "the baseline sighting of a run dir names nobody"

    tasks_watch.tick()
    assert rings == [], "nothing moved: no card, no ring"

    (carded / "perm" / "p1.req.json").write_text(
        json.dumps({"id": "p1", "tool": "Bash", "input": {}}), encoding="utf-8")
    assert tasks_watch.tick() == {SID}
    assert rings == [1], "raised: the folder is free, ring once"

    tasks_watch.tick()
    assert rings == [1], "the card is old news; a ring is not repeated"

    (carded / "perm" / "p1.decision.json").write_text(
        json.dumps({"decision": "allow"}), encoding="utf-8")
    tasks_watch.tick()
    assert rings == [1, 1], "answered: the folder is taken back, ring again"


def test_a_tick_with_no_card_does_not_ring(claude_home, carded, rings):
    """The ring is a hint the scheduler pays an early pass for, so it is only
    worth firing on the event itself: a transcript growing under a run that is
    still holding its folder changes nothing about the queue."""
    tasks_watch.reset()
    _registry(claude_home, SID, status="busy")
    _transcript(claude_home, SID)
    tasks_watch.tick()
    _transcript(claude_home, SID, lines=2)
    assert tasks_watch.tick() == {SID}, "the transcript grew"
    assert rings == []


# -------------------------------------------------------- lean on-demand (B3)


def test_a_lean_starts_the_watcher_at_startup_not_on_first_request(
        claude_home, tmp_path, monkeypatch):
    """`_startup_tasks_watch` is `on_startup_always`, so a lean process brings
    the watcher up with its lifespan: a lean page's long-poll must hear about
    edits another process's scheduler makes even if this process never served
    a tasks request itself. (`routers/tasks._ensure_duties` still calls
    `start()` per request as an idempotent fallback.)

    The spy never calls through to the real `start`, which would spawn a
    daemon thread this test would otherwise have to join or leak."""
    calls = []

    def recording_start():
        calls.append(True)
        tasks_watch._started = True

    monkeypatch.setattr(tasks_watch, "start", recording_start)
    monkeypatch.setattr(tasks_watch, "_started", False)

    app = create_app(start_dir=str(tmp_path), lean=True)
    assert "_startup_tasks_watch" in [
        f.__name__ for f in app.state.startup_handlers]

    with TestClient(app) as client:
        assert calls == [True], "lean must start the watcher with its lifespan"
        resp = client.get("/api/tasks")
        assert resp.status_code == 200
        assert tasks_watch._started is True


def test_concurrent_first_calls_start_the_loop_exactly_once(monkeypatch):
    """Two threads calling `start()` for the first time at once (the race this
    guards against: two near-simultaneous requests under `lean`, which calls
    `start()` on every request) must not both pass the `_started` check and
    each spawn a watcher thread. A sequential call proves idempotence but
    never exercises the window between the check and the set — this pins
    threads at a `Barrier` so they all call `start()` at the same instant.

    `_loop` is replaced with a no-op (count the calls, return immediately)
    so the spawned thread is both harmless and joinable, rather than the
    real forever-loop a leaked thread would otherwise run past this test."""
    monkeypatch.setattr(tasks_watch, "_started", False)
    monkeypatch.setattr(tasks_watch, "tick", lambda: None)
    loop_calls = []

    def fake_loop():
        loop_calls.append(1)

    monkeypatch.setattr(tasks_watch, "_loop", fake_loop)

    n = 8
    barrier = threading.Barrier(n)

    def call_start():
        barrier.wait(timeout=5)
        _REAL_TASKS_WATCH_START()

    threads = [threading.Thread(target=call_start) for _ in range(n)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=5)
        assert not t.is_alive(), "a start() caller never returned"

    # The spawned watcher thread(s) run `fake_loop` and return immediately;
    # give them a beat to finish before counting.
    deadline = time.monotonic() + 2
    while len(loop_calls) < 1 and time.monotonic() < deadline:
        time.sleep(0.01)

    assert loop_calls == [1], (
        f"expected exactly one watcher thread to start, got {len(loop_calls)}")
    assert tasks_watch._started is True


# ------------------------------------------------------- the snapshot builder
#
# With the watcher running, the listing is a snapshot one builder thread keeps
# current (routers/tasks.py `_builder_loop`); requests read it and do no I/O.
# `tasks_watch.start` is a no-op under conftest, so `running()` is faked here
# and the builder is driven by `notify` alone — the thread is the one under
# test, the watcher's own loop is not.

@pytest.fixture
def builder(claude_home, monkeypatch):
    monkeypatch.setattr(tasks_watch, "_started", True)
    _transcript(claude_home, SID)
    tasks_mod.warm()
    yield
    tasks_mod.reset_cache()


def _wait_for(pred, timeout=5.0):
    deadline = time.monotonic() + timeout
    while not pred():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.02)


def test_requests_read_the_snapshot_and_a_bump_rebuilds_it_once(builder, claude_home, monkeypatch):
    builds = []
    real = tasks_mod._build_task_rows
    monkeypatch.setattr(tasks_mod, "_build_task_rows",
                        lambda only=None: builds.append(only) or real(only))
    rows, gen = tasks_mod._listing()
    assert [r["key"] for r in rows] == [SID] and gen == tasks_watch.generation()
    assert builds == []  # served off the warm build, nothing rebuilt
    # Ten concurrent listings after one bump: one rebuild, every caller sees it.
    _transcript(claude_home, SID2)
    tasks_watch.notify({SID2})
    seen = []
    threads = [threading.Thread(target=lambda: seen.append(tasks_mod._listing()))
               for _ in range(10)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(10)
    assert all({r["key"] for r in rows} == {SID, SID2} for rows, _ in seen)
    assert all(gen == tasks_watch.generation() for _, gen in seen)
    _wait_for(lambda: len(builds) >= 1)
    assert builds == [None]


def test_changes_waits_for_the_snapshot_and_names_the_client_generation_when_it_cannot(
        builder, claude_home, monkeypatch):
    monkeypatch.setattr(tasks_mod, "SNAPSHOT_CATCHUP_SEC", 0.2)
    gate = threading.Event()
    real = tasks_mod._build_task_rows

    def slow(only=None):
        gate.wait(5)
        return real(only)
    monkeypatch.setattr(tasks_mod, "_build_task_rows", slow)
    with TestClient(create_app(str(claude_home))) as client:
        since = client.get("/api/tasks").json()["generation"]
        tasks_watch.notify({SID})
        # The build is stuck: the answer is "nothing yet" at the client's own
        # generation, so it asks again rather than skipping the change.
        stuck = client.get(f"/api/tasks/changes?since={since}&wait=0").json()
        assert stuck == {"generation": since, "rows": [], "gone": [],
                         "drafts": {"changed": [], "gone": []}, "seen": {}}
        gate.set()
        _wait_for(lambda: tasks_mod._snapshot.generation > since)
        answer = client.get(f"/api/tasks/changes?since={since}&wait=0").json()
        assert answer["generation"] == since + 1
        assert [r["key"] for r in answer["rows"]] == [SID]


def test_changes_answers_the_window_a_lagging_snapshot_can_speak_for(
        builder, claude_home, monkeypatch):
    """Akshil, 2026-12-04: with sessions writing every second and a build that
    takes seconds, the snapshot is always one build behind the watcher. The
    fast lane used to answer "nothing yet" every time and the Tasks tab sat on
    a stale status until its 20 s floor read. A snapshot past the client's
    generation answers the keys it covers, stamped with its own generation."""
    monkeypatch.setattr(tasks_mod, "SNAPSHOT_CATCHUP_SEC", 0.2)
    allow = threading.Semaphore(0)
    entered = threading.Event()
    real = tasks_mod._build_task_rows

    def gated(only=None):
        entered.set()  # the build has read its generation already
        allow.acquire(timeout=5)
        return real(only)
    with TestClient(create_app(str(claude_home))) as client:
        since = client.get("/api/tasks").json()["generation"]
        # Gated only now: the app's own startup warm has built with the real one.
        _wait_for(lambda: not tasks_mod._building)
        monkeypatch.setattr(tasks_mod, "_build_task_rows", gated)
        tasks_watch.notify({SID})               # since+1: the builder starts on it
        assert entered.wait(5)
        _transcript(claude_home, SID2)
        tasks_watch.notify({SID2})              # since+2: lands mid-build
        allow.release()                         # ONE build finishes, at since+1
        _wait_for(lambda: tasks_mod._snapshot.generation == since + 1)
        answer = client.get(f"/api/tasks/changes?since={since}&wait=0").json()
        assert answer["generation"] == since + 1
        assert [r["key"] for r in answer["rows"]] == [SID]
        assert answer["gone"] == []             # SID2 is not "gone", only not yet covered
        # A snapshot no newer than the client is still "nothing yet".
        again = client.get(f"/api/tasks/changes?since={since + 1}&wait=0").json()
        assert again == {"generation": since + 1, "rows": [], "gone": [],
                         "drafts": {"changed": [], "gone": []}, "seen": {}}
        allow.release()                         # the next build reaches since+2
        _wait_for(lambda: tasks_mod._snapshot.generation >= since + 2)
        rest = client.get(f"/api/tasks/changes?since={since + 1}&wait=0").json()
        assert rest["generation"] == since + 2
        assert [r["key"] for r in rest["rows"]] == [SID2]


def test_keys_between_names_only_the_window_asked_for():
    tasks_watch.reset()
    base = tasks_watch.generation()
    tasks_watch.notify({"a"})
    tasks_watch.notify({"b"})
    tasks_watch.notify({"c"})
    assert tasks_watch.keys_between(base, base + 2) == {"a", "b"}
    assert tasks_watch.keys_between(base + 2, base + 2) == frozenset()
    tasks_watch.notify_all()
    assert tasks_watch.keys_between(base, base + 4) is None
