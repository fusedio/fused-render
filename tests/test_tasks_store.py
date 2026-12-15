"""Task numbers and unread marks (fused_render/tasks_store.py).

The two global stores behind the Tasks page. What is tested here is the part
that has to survive being wrong exactly once: a task number the user has seen
must never change, and a message they did not read must never be marked read.
"""
import json
import os
import threading

import pytest

from fused_render import tasks_store
from tests import _machinery_records as records


@pytest.fixture(autouse=True)
def state_dir(tmp_path, monkeypatch):
    d = tmp_path / "fused-render-home" / "claude-sessions"
    d.mkdir(parents=True)
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(d))
    return d


@pytest.fixture()
def projects_dir(tmp_path, monkeypatch):
    d = tmp_path / "claude-projects"
    d.mkdir()
    monkeypatch.setattr(tasks_store, "PROJECTS_DIR", str(d))
    return d


@pytest.fixture(autouse=True)
def _clear_head_cache():
    tasks_store.reset_cache()
    yield
    tasks_store.reset_cache()


def _transcript(projects_dir, encoded, session_id, cwd, first_ts, prompt="hi", entrypoint=None):
    d = projects_dir / encoded
    d.mkdir(parents=True, exist_ok=True)
    path = d / f"{session_id}.jsonl"
    record = {
        "type": "user", "cwd": cwd, "timestamp": first_ts, "uuid": "u1",
        "message": {"role": "user", "content": [{"type": "text", "text": prompt}]},
    }
    if entrypoint is not None:
        record["entrypoint"] = entrypoint
    path.write_text(json.dumps(record) + "\n")
    return path


def _store(state_dir):
    return json.loads((state_dir / "task_ids.json").read_text())


# ----------------------------------------------------------------- numbering


def test_numbers_restart_at_one_in_every_project():
    """TASK-001 is a per-project name, not a global one — each folder counts
    from the start, which is what makes the number short enough to say out
    loud."""
    ids = tasks_store.ensure_ids([
        ("s1", "/home/a", 10.0),
        ("s2", "/home/a", 20.0),
        ("s3", "/home/b", 30.0),
    ])
    assert ids == {"s1": "TASK-001", "s2": "TASK-002", "s3": "TASK-001"}


def test_numbers_are_zero_padded_to_three_and_then_simply_grow(state_dir):
    """Padding lines a column up; it is not a limit."""
    (state_dir / "task_ids.json").write_text(
        json.dumps({"old": {"project": "/p", "n": 999}}))
    assert tasks_store.ensure_ids([("new", "/p", 1.0)]) == {"new": "TASK-1000"}


def test_a_number_is_allocated_once_and_survives_a_deletion(state_dir):
    """Deleting TASK-001 must not promote TASK-002. The rule is "max seen plus
    one", so a freed number is never handed out again."""
    tasks_store.ensure_ids([("s1", "/p", 1.0), ("s2", "/p", 2.0)])

    store = _store(state_dir)
    del store["s1"]  # the user deleted TASK-001
    (state_dir / "task_ids.json").write_text(json.dumps(store))

    again = tasks_store.ensure_ids([("s2", "/p", 2.0), ("s3", "/p", 3.0)])
    assert again["s2"] == "TASK-002", "an existing number was renumbered"
    assert again["s3"] == "TASK-003", "a deleted number was recycled"


def test_allocation_order_is_oldest_session_first():
    """A backfill numbers a project's history in the order it happened, not in
    whatever order the filesystem listed it."""
    ids = tasks_store.ensure_ids([
        ("newest", "/p", 300.0),
        ("oldest", "/p", 100.0),
        ("middle", "/p", 200.0),
    ])
    assert ids == {"oldest": "TASK-001", "middle": "TASK-002",
                   "newest": "TASK-003"}


def test_ensure_ids_is_idempotent():
    first = tasks_store.ensure_ids([("s1", "/p", 1.0), ("s2", "/p", 2.0)])
    second = tasks_store.ensure_ids([("s2", "/p", 2.0), ("s1", "/p", 1.0)])
    assert first == second


def test_an_unreadable_record_does_not_take_a_number_with_it(state_dir):
    """A corrupt record reads as "no number", and the key is re-allocated —
    never inherited as a zero that collides with the next allocation."""
    (state_dir / "task_ids.json").write_text(
        json.dumps({"s1": "nonsense", "s2": {"project": "/p", "n": "x"}}))
    ids = tasks_store.ensure_ids([("s1", "/p", 1.0), ("s2", "/p", 2.0)])
    assert ids == {"s1": "TASK-001", "s2": "TASK-002"}


def test_a_missing_store_is_not_an_error():
    assert tasks_store.task_ids() == {}
    assert tasks_store.task_number("nobody") == ""


# --------------------------------------------------------------------- rekey


def test_rekey_moves_the_number_onto_the_session_id(state_dir):
    """§5: a task exists before its session does. When the first run mints a
    session id the number FOLLOWS it — the row the user has been watching does
    not renumber the moment it finally runs."""
    pending = tasks_store.pending_key("20260816-090000-abc")
    tasks_store.ensure_ids([("other", "/p", 1.0), (pending, "/p", 2.0)])
    assert tasks_store.task_number(pending) == "TASK-002"

    assert tasks_store.rekey(pending, "session-xyz") == "TASK-002"
    assert tasks_store.task_number("session-xyz") == "TASK-002"
    assert tasks_store.task_number(pending) == ""
    assert pending not in _store(state_dir)


def test_rekey_does_not_renumber_a_session_that_already_has_one():
    """Two occurrences of one recurring message can chain into the same
    session. The first transfers; the second's number is spent, because reusing
    it is the one thing allocate-once forbids."""
    tasks_store.ensure_ids([("session", "/p", 1.0)])
    pending = tasks_store.pending_key("second")
    tasks_store.ensure_ids([(pending, "/p", 2.0)])

    assert tasks_store.rekey(pending, "session") == "TASK-001"
    # The spent number stays spent: its record is left where it is, unread by
    # anything, precisely so the next allocation cannot hand it out again.
    assert tasks_store.task_number(pending) == "TASK-002"
    assert tasks_store.ensure_ids([("later", "/p", 9.0)])["later"] == "TASK-003"


def test_rekey_of_something_that_has_no_number_does_nothing():
    assert tasks_store.rekey("nothing", "nowhere") == ""
    assert tasks_store.task_ids() == {}


def test_rekey_moved_reports_a_real_move_and_a_no_op_alike():
    """`rekey`'s callers (`schedule.py`, twice) fire-and-forget and never read
    its return; `_settle_new_chats` is the one caller that has to tell a real
    move apart from "already there", to stay idempotent (bugbot / live repro,
    2026-09-15)."""
    pending = tasks_store.pending_key("first")
    tasks_store.ensure_ids([(pending, "/p", 1.0)])
    assert tasks_store.rekey_moved(pending, "session-a") is True
    assert tasks_store.task_number("session-a") == "TASK-001"
    assert tasks_store.task_number(pending) == ""

    # session-b already has its own number: nothing to move.
    tasks_store.ensure_ids([("session-b", "/p", 2.0)])
    second = tasks_store.pending_key("second")
    tasks_store.ensure_ids([(second, "/p", 3.0)])
    assert tasks_store.rekey_moved(second, "session-b") is False
    assert tasks_store.task_number(second) == "TASK-003", \
        "the spent number stays spent, exactly like a plain rekey"


def test_a_no_op_rekey_stamps_the_old_key_spent_so_it_is_asked_once():
    """The fix for the settle loop (bugbot / live repro, 2026-09-15): before
    this, a rekey onto an already-numbered target left the old record
    unchanged, and `task_ids()` went on returning it as if it were still a
    live reservation forever. Now it is stamped, and asking again is a no-op
    that changes nothing further."""
    tasks_store.ensure_ids([("session", "/p", 1.0)])
    pending = tasks_store.pending_key("second")
    tasks_store.ensure_ids([(pending, "/p", 2.0)])

    assert tasks_store.rekey_moved(pending, "session") is False
    rec = tasks_store.task_ids()[pending]
    assert rec == {"project": "/p", "n": 2, "spent": True, "moved_to": "session"}

    # Idempotent: asking again reports the same "nothing moved" and leaves the
    # stamped record exactly as it is.
    assert tasks_store.rekey_moved(pending, "session") is False
    assert tasks_store.task_ids()[pending] == rec


# --------------------------------------------------- a draft that moves house


def test_reproject_renumbers_a_draft_in_the_project_it_now_points_at():
    """The one exception to allocate-once, and only for a row nobody has been
    promised anything about: a draft numbered under the folder the modal opened
    on and then pointed somewhere else (Akshil, 2026-09-11)."""
    draft = "draft:d1"
    assert tasks_store.ensure_ids([(draft, "/a", 1.0)],
                                  reproject=True)[draft] == "TASK-001"
    assert tasks_store.ensure_ids([(draft, "/b", 1.0)],
                                  reproject=True)[draft] == "TASK-001", \
        "the first number of /b, not the one it carried out of /a"
    assert tasks_store.task_ids()[draft] == {"project": "/b", "n": 1}
    # Idempotent from there: the project it names is the project it is in.
    assert tasks_store.ensure_ids([(draft, "/b", 1.0)],
                                  reproject=True)[draft] == "TASK-001"


def test_a_reprojected_number_is_spent_not_released():
    """Gaps over renumbering, the same price every delete in here pays: /a's
    high-water mark stands, so nothing is handed TASK-001 twice."""
    draft = "draft:d1"
    tasks_store.ensure_ids([(draft, "/a", 1.0)], reproject=True)
    tasks_store.ensure_ids([(draft, "/b", 1.0)], reproject=True)
    assert tasks_store.ensure_ids([("next", "/a", 2.0)])["next"] == "TASK-002"


def test_a_booked_number_is_never_reprojected():
    """`pending:<entry-id>` is a scheduled task, and its number is one the user
    has already been shown as final — the renumber schedule.py's `replaces`
    rekey exists to prevent."""
    key = tasks_store.pending_key("e1")
    tasks_store.ensure_ids([(key, "/a", 1.0)])
    assert tasks_store.ensure_ids([(key, "/b", 1.0)], reproject=True)[key] == \
        "TASK-001"
    assert tasks_store.task_ids()[key] == {"project": "/a", "n": 1}


def test_a_draft_with_no_target_keeps_the_number_it_has():
    """"Somewhere else" is not somewhere. A cleared target names no project, so
    there is nothing to renumber INTO — and nothing is spent on the parent
    folders a half-typed path passes through on its way to the real one."""
    draft = "draft:d1"
    tasks_store.ensure_ids([(draft, "/a", 1.0)], reproject=True)
    assert tasks_store.ensure_ids([(draft, "", 1.0)],
                                  reproject=True)[draft] == "TASK-001"
    assert tasks_store.task_ids()[draft] == {"project": "/a", "n": 1}


def test_a_project_change_moves_nothing_without_the_flag():
    """Off by default: the listing's own `_numbers` passes a session's project
    on every poll, and a transcript read two ways must not renumber a task."""
    tasks_store.ensure_ids([("s1", "/a", 1.0)])
    assert tasks_store.ensure_ids([("s1", "/b", 1.0)])["s1"] == "TASK-001"
    assert tasks_store.task_ids()["s1"] == {"project": "/a", "n": 1}


# ------------------------------------------------------------------- backfill


def test_backfill_numbers_every_session_oldest_first_per_project(projects_dir):
    _transcript(projects_dir, "-home-a", "s-late", "/home/a", "2026-08-16T12:00:00Z")
    _transcript(projects_dir, "-home-a", "s-early", "/home/a", "2026-08-16T09:00:00Z")
    _transcript(projects_dir, "-home-b", "s-other", "/home/b", "2026-08-16T11:00:00Z")

    ids = tasks_store.backfill()
    assert ids == {"s-early": "TASK-001", "s-late": "TASK-002",
                   "s-other": "TASK-001"}


def test_backfill_is_idempotent_and_only_picks_up_what_is_new(projects_dir,
                                                              state_dir):
    _transcript(projects_dir, "-home-a", "s1", "/home/a", "2026-08-16T09:00:00Z")
    first = tasks_store.backfill()
    before = _store(state_dir)

    # A session that started EARLIER shows up late (it was on another machine,
    # or the folder was only just readable). It must not renumber s1.
    _transcript(projects_dir, "-home-a", "s0", "/home/a", "2026-08-16T01:00:00Z")
    second = tasks_store.backfill()

    assert second["s1"] == first["s1"] == "TASK-001"
    assert second["s0"] == "TASK-002"
    assert _store(state_dir)["s1"] == before["s1"]

    # And a third run changes nothing at all.
    assert tasks_store.backfill() == second


def test_backfill_skips_a_transcript_with_no_readable_cwd(projects_dir):
    """Filing them all under "" would pool every unreadable session into one
    nameless project and take numbers there."""
    d = projects_dir / "-home-a"
    d.mkdir(parents=True)
    (d / "broken.jsonl").write_text("{not json\n")
    assert tasks_store.backfill() == {}


# ------------------------------------------------------------- message ids


def test_message_ids_are_the_position_in_the_thread():
    assert tasks_store.message_ids(3) == ["MSG-001", "MSG-002", "MSG-003"]
    assert tasks_store.message_ids(0) == []
    assert tasks_store.format_message_id(12) == "MSG-012"


def test_message_number_reads_back_and_refuses_nonsense():
    assert tasks_store.message_number("MSG-012") == 12
    assert tasks_store.message_number("MSG-1000") == 1000
    for junk in ("", "12", "TASK-001", "MSG-x", None, "MSG-"):
        assert tasks_store.message_number(junk) == 0


# ---------------------------------------------------------------- the unread


def test_marking_one_message_read_leaves_an_older_one_unread():
    """The whole reason the record is a SET. A watermark would swallow MSG-002,
    which is a notification lost silently — the one failure unread exists to
    prevent."""
    tasks_store.mark_read("t", "MSG-003")
    state = tasks_store.read_state()
    assert tasks_store.is_read(state, "t", "MSG-003")
    assert not tasks_store.is_read(state, "t", "MSG-002")
    assert not tasks_store.is_read(state, "t", "MSG-004")
    assert tasks_store.read_count(state, "t", 5) == 1


def test_a_thread_read_through_compacts_to_a_floor(state_dir):
    for n in (1, 2, 3):
        tasks_store.mark_read("t", tasks_store.format_message_id(n))
    record = json.loads((state_dir / "read.json").read_text())["t"]
    assert record["read_floor"] == 3
    assert record["read_ids"] == []
    state = tasks_store.read_state()
    assert all(tasks_store.is_read(state, "t", f"MSG-00{n}") for n in (1, 2, 3))
    assert not tasks_store.is_read(state, "t", "MSG-004")


def test_a_gap_filled_in_later_collapses_the_whole_run(state_dir):
    tasks_store.mark_read("t", "MSG-003")
    tasks_store.mark_read("t", "MSG-001")
    record = json.loads((state_dir / "read.json").read_text())["t"]
    assert record["read_floor"] == 1 and record["read_ids"] == ["MSG-003"]

    tasks_store.mark_read("t", "MSG-002")
    record = json.loads((state_dir / "read.json").read_text())["t"]
    assert record["read_floor"] == 3 and record["read_ids"] == []


def test_a_whole_task_mark_is_one_write_and_lands_as_the_watermark(state_dir):
    """"Mark read" on a task row. The point of the batch is that it is ONE
    read-modify-write for a thread of any length — 89 messages was 89 of them —
    and the compaction the single mark already had is what turns it into the
    integer that means "all of it"."""
    record = tasks_store.mark_read_many("t", tasks_store.message_ids(89))
    assert record["read_floor"] == 89
    assert record["read_ids"] == []
    on_disk = json.loads((state_dir / "read.json").read_text())["t"]
    assert on_disk == record

    state = tasks_store.read_state()
    assert tasks_store.read_count(state, "t", 89) == 89
    # And nothing beyond it: a message that has not arrived yet is not read.
    assert not tasks_store.is_read(state, "t", "MSG-090")


def test_a_whole_task_mark_keeps_the_exact_truth_around_a_gap(state_dir):
    """The batch marks the ids it is GIVEN and nothing else, which is what lets
    the router leave a still-pending message alone: MSG-002 has not happened, so
    it is not passed, and it must not come back already-read when it fires."""
    record = tasks_store.mark_read_many("t", ["MSG-001", "MSG-003", "MSG-004"])
    assert record["read_floor"] == 1
    assert record["read_ids"] == ["MSG-003", "MSG-004"]
    state = tasks_store.read_state()
    assert not tasks_store.is_read(state, "t", "MSG-002")
    assert tasks_store.read_count(state, "t", 4) == 3


def test_the_batch_and_the_single_mark_are_one_mechanism(state_dir):
    """mark_read IS mark_read_many of one, so the two cannot drift apart in what
    they compact or what they promise."""
    tasks_store.mark_read("a", "MSG-002")
    tasks_store.mark_read_many("b", ["MSG-002"])
    state = json.loads((state_dir / "read.json").read_text())
    assert state["a"]["read_ids"] == state["b"]["read_ids"] == ["MSG-002"]
    assert state["a"]["read_floor"] == state["b"]["read_floor"] == 0
    # An id that is not one is not recorded as a read message.
    record = tasks_store.mark_read_many("c", ["MSG-001", "nonsense", ""])
    assert record["read_floor"] == 1 and record["read_ids"] == []


def test_a_second_whole_task_mark_never_moves_another_task(state_dir):
    tasks_store.mark_read_many("t", tasks_store.message_ids(3))
    tasks_store.mark_read("u", "MSG-002")
    state = tasks_store.read_state()
    assert tasks_store.read_count(state, "t", 3) == 3
    assert tasks_store.read_count(state, "u", 3) == 1
    assert not tasks_store.is_read(state, "u", "MSG-001")


def test_read_count_never_exceeds_the_thread(state_dir):
    """A mark left over from a transcript that was replaced must not drive an
    unread count negative."""
    tasks_store.mark_read("t", "MSG-009")
    state = tasks_store.read_state()
    assert tasks_store.read_count(state, "t", 3) == 0
    assert tasks_store.read_count(state, "t", 9) == 1


def test_last_read_at_is_recorded_but_is_not_the_floor(state_dir):
    tasks_store.mark_read("t", "MSG-005", now=1755300000.0)
    record = json.loads((state_dir / "read.json").read_text())["t"]
    assert record["last_read_at"] == 1755300000.0
    # It is a wall clock, not a watermark: everything below MSG-005 is still
    # unread however long ago it happened.
    state = tasks_store.read_state()
    assert not tasks_store.is_read(state, "t", "MSG-004")


def test_the_baseline_marks_everything_that_already_exists_read(state_dir):
    """Day one. Unread has to mean "arrived since I started using this" — a
    fresh store that called every message ever written unread put a badge on
    174 of 192 rows on a real machine."""
    assert not tasks_store.initialized(tasks_store.read_state())
    assert tasks_store.initialize([("t", 10), ("u", 0)], now=1755300000.0)

    state = tasks_store.read_state()
    assert tasks_store.initialized(state)
    assert tasks_store.read_count(state, "t", 10) == 10
    assert tasks_store.is_read(state, "t", "MSG-010")
    # The message after the baseline is the first genuinely new one.
    assert not tasks_store.is_read(state, "t", "MSG-011")
    # A task with nothing in it takes no floor at all.
    assert "u" not in state


def test_the_baseline_is_stamped_exactly_once(state_dir):
    """A second run must not move it forward and silently mark unread things
    read."""
    tasks_store.initialize([("t", 3)], now=1755300000.0)
    assert tasks_store.initialize([("t", 9)], now=1755400000.0) is False

    state = tasks_store.read_state()
    assert state[tasks_store.INIT_KEY] == 1755300000.0
    assert not tasks_store.is_read(state, "t", "MSG-004")


def test_an_explicit_mark_still_works_above_the_baseline(state_dir):
    tasks_store.initialize([("t", 3)], now=1755300000.0)
    tasks_store.mark_read("t", "MSG-005")
    state = tasks_store.read_state()
    assert tasks_store.is_read(state, "t", "MSG-005")
    assert not tasks_store.is_read(state, "t", "MSG-004")
    assert tasks_store.read_count(state, "t", 5) == 4


def test_the_baseline_keeps_marks_made_before_it(state_dir):
    """Marking before the first listing is possible (the thread endpoint is
    reachable on its own), and the baseline must only ever add to what is
    read."""
    tasks_store.mark_read("t", "MSG-009")
    tasks_store.initialize([("t", 3)], now=1755300000.0)
    state = tasks_store.read_state()
    assert tasks_store.is_read(state, "t", "MSG-009")
    assert tasks_store.is_read(state, "t", "MSG-003")


def test_the_baseline_key_is_not_mistaken_for_a_task(state_dir):
    tasks_store.initialize([("t", 1)], now=1755300000.0)
    state = tasks_store.read_state()
    assert not tasks_store.is_read(state, tasks_store.INIT_KEY, "MSG-001")
    assert tasks_store.read_count(state, tasks_store.INIT_KEY, 5) == 0


def test_a_corrupt_read_store_reads_as_nothing_read(state_dir):
    (state_dir / "read.json").write_text("{{{ not json")
    assert tasks_store.read_state() == {}
    assert not tasks_store.is_read({}, "t", "MSG-001")


def test_concurrent_marks_all_survive(state_dir):
    """Two writers, one file. Without the read-modify-write inside the lock the
    second would persist a snapshot taken before the first's change and silently
    drop it."""
    errors = []

    def mark(prefix):
        try:
            for n in range(1, 26):
                tasks_store.mark_read(f"{prefix}{n}", "MSG-001")
        except Exception as exc:  # noqa: BLE001 — reported, not swallowed
            errors.append(exc)

    threads = [threading.Thread(target=mark, args=(p,)) for p in ("a", "b")]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert not errors
    state = tasks_store.read_state()
    assert len(state) == 50
    assert all(tasks_store.is_read(state, f"a{n}", "MSG-001") for n in range(1, 26))
    assert all(tasks_store.is_read(state, f"b{n}", "MSG-001") for n in range(1, 26))


def test_concurrent_allocations_do_not_collide(state_dir):
    """Two listings racing to number the same project must not hand out one
    number twice."""

    def allocate(prefix):
        for n in range(10):
            tasks_store.ensure_ids([(f"{prefix}{n}", "/p", float(n))])

    threads = [threading.Thread(target=allocate, args=(p,)) for p in ("a", "b")]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    numbers = sorted(rec["n"] for rec in tasks_store.task_ids().values())
    assert numbers == list(range(1, 21))


# ------------------------------------------------------------------ the head


def test_the_head_is_cached_against_the_file_size(projects_dir):
    path = _transcript(projects_dir, "-home-a", "s1", "/home/a",
                       "2026-08-16T09:00:00Z", prompt="first thing")
    assert tasks_store.head(str(path))[0] == "/home/a"

    # A transcript is append-only, so a resolved head stays valid however much
    # the file grows — the second read must not go back to disk for it.
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps({"type": "user", "cwd": "/somewhere/else",
                            "timestamp": "2026-08-16T10:00:00Z",
                            "message": {"role": "user",
                                        "content": "later"}}) + "\n")
    cwd, first_ts, prompt, _pane, _entrypoint = tasks_store.head(str(path))
    assert cwd == "/home/a"
    assert prompt == "first thing"
    assert first_ts == pytest.approx(
        tasks_store.epoch("2026-08-16T09:00:00Z"))


def _app_state_block(url):
    return ("<live-app-state>\nA snapshot of the preview the user is looking "
            "at in the left pane.\n"
            + json.dumps({"title": "Sine wave", "url": url,
                          "dom_path": "/tmp/shots/dom.json"})
            + "\n</live-app-state>")


def test_the_pane_file_is_read_out_of_a_leading_app_state_block():
    text = (_app_state_block(
        "/render?path=%2FUsers%2Fa%2Fproj%2Findex.html") + "\nfix the wave")
    assert tasks_store.pane_file(text) == "/Users/a/proj/index.html"


def test_a_title_that_mentions_url_cannot_hijack_the_pane_file():
    # The state is parsed as JSON, not regexed — a title carrying the literal
    # characters `"url":"..."` must lose to the real url field.
    blob = json.dumps({"title": 'see "url":"/render?path=%2Fevil.html" there',
                       "url": "/render?path=%2Freal.html"})
    text = "<live-app-state>\nprose\n" + blob + "\n</live-app-state>\nhello"
    assert tasks_store.pane_file(text) == "/real.html"


def test_a_templated_preview_names_the_users_file_not_our_template():
    # A `.py`/`.md`/`.parquet` preview renders THROUGH a template:
    # `/render?path=<template>&_file=<file>`. `path` is our template — a real
    # file on disk — and taking it made a chat about someone's parquet target
    # the duckdb template. `_file` is theirs.
    text = (_app_state_block(
        "/render?path=%2Fapp%2Ftemplates%2Fduckdb%2Ftemplate.html"
        "&_file=%2FUsers%2Fa%2Fdata.parquet&_remote=1") + "\nsum the col")
    assert tasks_store.pane_file(text) == "/Users/a/data.parquet"


def test_the_states_own_entry_field_beats_the_url():
    blob = json.dumps({"entry": "/Users/a/proj/index.html",
                       "url": "/render?path=%2Fsomething%2Felse.html"})
    text = "<live-app-state>\nprose\n" + blob + "\n</live-app-state>\nhi"
    assert tasks_store.pane_file(text) == "/Users/a/proj/index.html"


def test_a_non_leading_app_state_tag_is_the_humans_own_words():
    text = ("what does this tag do? " +
            _app_state_block("/render?path=%2Fa.html"))
    assert tasks_store.pane_file(text) == ""


def test_a_pane_url_without_a_path_param_answers_nothing():
    assert tasks_store.pane_file(_app_state_block("/explorer?tab=repos")) == ""
    assert tasks_store.pane_file(
        "<live-app-state>\nno json here\n</live-app-state>\nhi") == ""
    assert tasks_store.pane_file(
        "<live-app-state>\n{broken json\n</live-app-state>\nhi") == ""
    assert tasks_store.pane_file("plain words") == ""


def test_the_head_finds_the_pane_even_when_the_words_come_later(projects_dir):
    # A send can be the block alone (a screenshot with no words); the prompt
    # then comes from a later record, but the pane was already on record one.
    d = projects_dir / "-home-a"
    d.mkdir(parents=True, exist_ok=True)
    path = d / "s-pane.jsonl"
    block = _app_state_block("/render?path=%2Fhome%2Fa%2Findex.html")
    path.write_text(
        json.dumps({"type": "user", "cwd": "/home/a",
                    "timestamp": "2026-08-16T09:00:00Z", "uuid": "u1",
                    "message": {"role": "user", "content": block}}) + "\n" +
        json.dumps({"type": "user", "cwd": "/home/a",
                    "timestamp": "2026-08-16T09:01:00Z", "uuid": "u2",
                    "message": {"role": "user",
                                "content": "actual words"}}) + "\n")
    cwd, _ts, prompt, pane, _entrypoint = tasks_store.head(str(path))
    assert cwd == "/home/a"
    assert prompt == "actual words"
    assert pane == "/home/a/index.html"


def test_the_project_of_a_cwd_is_the_folder_itself():
    assert tasks_store.project_of("/home/a/") == "/home/a"
    assert tasks_store.project_of("/") == "/"
    assert tasks_store.project_of("") == ""


def test_an_unreadable_transcript_costs_only_itself(tmp_path):
    assert tasks_store.head(str(tmp_path / "nope.jsonl")) == \
        (None, None, "", "", None)


# ------------------------------------------------------------- entrypoint


def test_the_head_reads_entrypoint_off_the_first_user_record(projects_dir):
    path = _transcript(projects_dir, "-home-a", "s-cli", "/home/a",
                        "2026-08-16T09:00:00Z", prompt="hi", entrypoint="cli")
    assert tasks_store.head(str(path))[4] == "cli"


def test_the_head_reads_sdk_cli_entrypoint(projects_dir):
    path = _transcript(projects_dir, "-home-a", "s-sdk", "/home/a",
                        "2026-08-16T09:00:00Z", prompt="hi", entrypoint="sdk-cli")
    assert tasks_store.head(str(path))[4] == "sdk-cli"


def test_a_transcript_with_no_entrypoint_field_answers_none(projects_dir):
    # Older transcripts, predating the field, must never be defaulted to a
    # made-up value — the notification gate downstream (task-status-notify.ts)
    # treats "unknown" as "not cli" and must be able to tell the two apart.
    path = _transcript(projects_dir, "-home-a", "s-none", "/home/a",
                        "2026-08-16T09:00:00Z", prompt="hi")
    assert tasks_store.head(str(path))[4] is None


def test_entrypoint_is_cached_alongside_the_rest_of_the_head(projects_dir):
    path = _transcript(projects_dir, "-home-a", "s-cache", "/home/a",
                        "2026-08-16T09:00:00Z", prompt="first thing",
                        entrypoint="cli")
    assert tasks_store.head(str(path))[4] == "cli"
    # A resolved head is cached against file size — appending must not force
    # a re-read that could (incorrectly) change the already-resolved answer.
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps({"type": "user", "cwd": "/home/a",
                            "timestamp": "2026-08-16T10:00:00Z",
                            "entrypoint": "sdk-cli",
                            "message": {"role": "user",
                                        "content": "later"}}) + "\n")
    assert tasks_store.head(str(path))[4] == "cli"


def test_epoch_reads_z_and_naive_stamps_as_utc():
    assert tasks_store.epoch("2026-08-16T09:00:00Z") == \
        tasks_store.epoch("2026-08-16T09:00:00+00:00")
    assert tasks_store.epoch("2026-08-16T09:00:00") == \
        tasks_store.epoch("2026-08-16T09:00:00Z")
    assert tasks_store.epoch("not a time") is None
    assert tasks_store.epoch(None) is None


def test_the_store_dir_is_global_not_branch_nested(monkeypatch):
    """Sessions are one pool for the machine, so a number allocated from a
    worktree must still be that task's number on main. Same rule, same
    directory, as claude_sessions.py's own state."""
    monkeypatch.setenv("FUSED_RENDER_HOME", "/tmp/whatever")
    import importlib

    reloaded = importlib.reload(tasks_store)
    try:
        assert reloaded.STATE_DIR == os.path.join("/tmp/whatever",
                                                  "claude-sessions")
    finally:
        importlib.reload(tasks_store)


# ------------------------------------------------------------- the machinery
# One stripper, in one place, for the four readers that parse a transcript's
# first user message. Before this they each had their own policy and no two
# agreed: the Tasks list dropped every record opening with a known tag (so a
# `<live-app-state>` prefix took the user's words with it), tasks_store and the
# session picker filtered nothing at all (so rows were titled `<live-app-state>`),
# and the template's own list dropped anything starting with "<". See the tag
# lists in tasks_store for the corpus counts behind the DROP/STRIP split.


def test_a_prepended_block_is_stripped_and_the_words_survive():
    """THE BUG. `<live-app-state>` is not machinery-only — the fused-render
    Claude page puts it in FRONT of what the user typed, so dropping the record
    deletes the human's message. One real session's only message was this
    string, and "what is this" was gone from the app entirely."""
    assert tasks_store.strip_machinery(
        records.prefixed(records.APP_STATE, records.PANE_SHOT,
                         records.PROSE)) == records.PROSE
    # …and it is therefore NOT machinery, whatever the leading tag is.
    assert tasks_store.is_machinery(
        records.prefixed(records.APP_STATE, records.PROSE)) is False


def test_the_annotation_preamble_is_stripped_down_to_the_note():
    """The annotation block carries no tag — one sentence, field notes for the
    model, and a fenced json array. Anchored on the fence, and only at position
    zero, which is why `composeOutgoing` fixes the block order."""
    assert tasks_store.strip_machinery(
        records.prefixed(records.APP_STATE, records.ANNOTATION,
                         records.ANNOTATED_ASK)) == records.ANNOTATED_ASK
    # The preamble alone, with no words after the fence, leaves nothing — a real
    # send (annotations and no typed message). The strip's answer stays "";
    # naming such a send is `ann_notes`' job, not this function's.
    assert tasks_store.strip_machinery(records.ANNOTATION) == ""
    assert tasks_store.strip_machinery(records.ANNOTATION_NOTED) == ""


def test_the_notes_on_the_pins_name_a_send_that_carried_no_words():
    """Annotations have needed no message since the "apply the comments"
    prefill was deleted, so for such a send the notes on the pins are the only
    text in the record a human wrote — and every reader was built on words
    arriving as free text. A SECOND source rather than a wider strip:
    `is_machinery` asks `strip_machinery` whether a record is worth keeping,
    and that question has a different answer."""
    assert tasks_store.ann_notes(
        records.prefixed(records.APP_STATE, records.PANE_SHOT,
                         records.ANNOTATION_NOTED)) == records.ANNOTATION_NOTE
    # A pin the user placed and wrote nothing on is still not a title, and
    # neither is anything that is not an annotation block at all.
    assert tasks_store.ann_notes(records.ANNOTATION) == ""
    assert tasks_store.ann_notes(records.PROSE) == ""
    assert tasks_store.ann_notes("") == ""


def test_a_head_prompt_falls_back_to_the_notes(tmp_path):
    """The end the Tasks list actually reads: a chat whose only user record is
    an annotation send used to hand it a blank title."""
    path = tmp_path / "t.jsonl"
    with open(path, "w", encoding="utf-8") as fh:
        json.dump({"cwd": str(tmp_path), "type": "user",
                   "timestamp": "2026-08-20T12:00:00Z",
                   "message": {"role": "user", "content": records.prefixed(
                       records.APP_STATE, records.ANNOTATION_NOTED)}}, fh)
        fh.write("\n")
    assert tasks_store.head(str(path))[2] == records.ANNOTATION_NOTE


def test_a_wordless_send_is_empty_but_still_not_machinery():
    """A screenshot with no words is something the USER did. `is_machinery` says
    "Claude Code wrote this whole record", so it must be false here even though
    the strip leaves nothing — a caller that wants "no words" asks the strip."""
    wordless = records.prefixed(records.APP_STATE, records.PANE_SHOT)
    assert tasks_store.strip_machinery(wordless) == ""
    assert tasks_store.is_machinery(wordless) is False


@pytest.mark.parametrize("text", [
    records.TASK_NOTIFICATION,
    records.SLASH_COMMAND,
    records.SLASH_COMMAND_ARGS,
    records.LOCAL_COMMAND_STDOUT,
    records.BASH_ENVELOPE,
])
def test_the_records_claude_code_writes_are_machinery_whole(text):
    assert tasks_store.strip_machinery(text) == ""
    assert tasks_store.is_machinery(text) is True


def test_a_half_written_machinery_record_is_still_machinery():
    """A transcript caught mid-flush has the opener and no close, so no balanced
    strip can fire. Everything from a machinery opener on is machinery whatever
    follows it, which is the same fallback template.html's BLOCK_OPENERS pass
    makes for a truncated preview."""
    assert tasks_store.strip_machinery(
        records.TASK_NOTIFICATION_HALF_WRITTEN) == ""
    assert tasks_store.is_machinery(records.TASK_NOTIFICATION_HALF_WRITTEN) is True


def test_a_tag_further_in_leaves_a_real_message_real():
    """Only a LEADING block is machinery. `<system-reminder>` appended to
    something a human typed is the pre-existing rule and the reason every match
    here is anchored at position zero."""
    said = "now ship it <system-reminder>be careful</system-reminder>"
    assert tasks_store.strip_machinery(said) == said
    assert tasks_store.is_machinery(said) is False


def test_markup_the_user_typed_is_not_a_machinery_block():
    """Why the strip knows the tag NAMES instead of matching `<\\w+>`: this is a
    real question about real markup, and a generic matcher would silently eat
    the half of it that makes it a question — the same class of bug as dropping
    the app-state prefix."""
    said = "<div class=\"card\">Order now</div> why does this render twice?"
    assert tasks_store.strip_machinery(said) == said
    assert tasks_store.is_machinery(said) is False


def test_the_slash_command_is_read_out_of_the_envelope_in_either_order():
    """A session whose only user records are a slash command has no prose to be
    named from, and the command IS real information. Both orders, because real
    transcripts contain both."""
    assert tasks_store.slash_command(records.SLASH_COMMAND) == "/making-a-release"
    assert tasks_store.slash_command(records.SLASH_COMMAND_ARGS) == "/model"
    assert tasks_store.slash_command(records.TASK_NOTIFICATION) == ""
    assert tasks_store.slash_command(records.PROSE) == ""


def test_the_head_prompt_is_the_words_not_the_block(projects_dir):
    path = _transcript(projects_dir, "-home-a", "s1", "/home/a",
                       "2026-08-16T09:00:00Z",
                       prompt=records.prefixed(records.APP_STATE, records.PROSE))
    assert tasks_store.head(str(path))[2] == records.PROSE


def test_the_head_keeps_scanning_past_a_machinery_record(projects_dir):
    """An empty remainder is not an answer. Accepting one gave the row a blank
    title while the message that could have named it sat two lines further
    down."""
    path = _transcript(projects_dir, "-home-a", "s1", "/home/a",
                       "2026-08-16T09:00:00Z", prompt=records.TASK_NOTIFICATION)
    with open(path, "a", encoding="utf-8") as f:
        for extra in ({"isSidechain": True, "text": "go and research this"},
                      {"text": "fix the parser"}):
            f.write(json.dumps({
                "type": "user", "cwd": "/home/a",
                "timestamp": "2026-08-16T09:01:00Z",
                "isSidechain": extra.get("isSidechain", False),
                "message": {"role": "user",
                            "content": [{"type": "text",
                                         "text": extra["text"]}]}}) + "\n")
    # Not the notification, and not the SUBAGENT's prompt either — `isSidechain`
    # is a prompt this module writes for a subagent, never one the user typed,
    # and its sibling reader in claude_agent/agent.py has always skipped it.
    assert tasks_store.head(str(path))[2] == "fix the parser"


# ------------------------------------------------- the send with no words at all


@pytest.mark.parametrize("text,expected", [
    (records.PANE_SHOT, "pane screenshot"),
    (records.PANE_SHOT_NO_KIND, "pane screenshot"),
    (records.PANE_SHOT_WITH_PANE, "pane screenshot"),
    (records.PANE_SHOT_IMAGE, "images"),
    (records.PANE_SHOT_IMAGES, "images"),
    (records.PANE_SHOT_FILE, "files"),
    (records.PANE_SHOT_MIXED_FILES, "files"),
    (records.ANNOTATION_TAGGED_SILENT, "annotations"),
    (records.ANNOTATION, "annotations"),
    (records.PROSE, ""),
    (records.TASK_NOTIFICATION, ""),
    ("", ""),
])
def test_a_wordless_send_is_named_for_what_it_carried(text, expected):
    """`carried_words` is `stripBlocks`' marker branch, and the words are the
    page's own. Every case here was run through the client's copy
    (frontend/src/apps/claude/protocol/wire.ts) and came back identical."""
    assert tasks_store.carried_words(text) == expected


def test_two_kinds_in_one_send_are_named_for_both():
    """The chat joins its markers with `" + "`, annotations first. A send that
    pinned three spots without typing on them AND attached the overview
    screenshot is both things."""
    assert tasks_store.carried_words(records.prefixed(
        records.APP_STATE, records.PANE_SHOT,
        records.ANNOTATION_TAGGED_SILENT)) == "annotations + pane screenshot"


def test_the_marker_words_are_the_pages_own():
    """D146 / PY-15: `wire.ts` and `tasks_store` may not import each other, so
    the four substitute texts are spelled twice. This is the test the comment is
    not — reword a marker in the page and a listing row starts saying something
    the bubble beside it does not.

    The page's constants carry U+2063 INVISIBLE SEPARATOR in front of the word
    (that sigil is how it tells its own substitute text from a reader who typed
    "files"); it is stripped for everything a human reads, and what this module
    writes IS what a human reads."""
    wire = os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
        "frontend", "src", "apps", "claude", "protocol", "wire.ts")
    page = {}
    for line in open(wire, encoding="utf-8").read().splitlines():
        line = line.strip()
        for const in ("MARKER_ANN", "MARKER_VIEW", "MARKER_IMG", "MARKER_FILE"):
            prefix = "export const %s = MARKER_SIGIL + \"" % const
            if line.startswith(prefix):
                page[const] = line[len(prefix):].split('"')[0]
        if line.startswith('export const MARKER_JOIN = "'):
            page["MARKER_JOIN"] = line.split('"')[1]
    assert page == {"MARKER_ANN": tasks_store.MARKER_ANN,
                    "MARKER_VIEW": tasks_store.MARKER_VIEW,
                    "MARKER_IMG": tasks_store.MARKER_IMG,
                    "MARKER_FILE": tasks_store.MARKER_FILE,
                    "MARKER_JOIN": tasks_store.MARKER_JOIN}, (
        "the page's markers and this module's have drifted")


@pytest.mark.parametrize("text,expected", [
    # Words win over everything, wherever the blocks sit.
    (records.prefixed(records.APP_STATE, records.PANE_SHOT, records.PROSE),
     records.PROSE),
    # No words, but the user wrote on their pins — those notes are the only
    # thing in the record a human typed.
    (records.prefixed(records.APP_STATE, records.ANNOTATION_TAGGED),
     records.ANNOTATION_TAGGED_NOTES),
    # Nothing typed anywhere: the send is named for what it carried.
    (records.prefixed(records.APP_STATE, records.ANNOTATION_TAGGED_SILENT),
     "annotations"),
    (records.prefixed(records.APP_STATE, records.PANE_SHOT), "pane screenshot"),
    # …and a record that carried none of the three is still nothing to show.
    (records.APP_STATE, ""),
])
def test_user_words_is_the_three_steps_in_order(text, expected):
    """The one rule the three readers share: typed words, then the notes on the
    pins, then the marker. Before it, `tasks.py::_prompt` took only the first
    step and dropped every wordless send — which cost the chat its rows on the
    Tasks page AND, because status is derived from the messages, its status."""
    assert tasks_store.user_words(text) == expected


def test_a_head_prompt_settles_for_the_marker_only_when_nothing_said_anything(
        projects_dir):
    """Both halves, and the second is why the marker is NOT simply `user_words`
    here. A row titled "pane screenshot" while the words that could name it sit
    one record further down is the same bug `strip_machinery`'s empty answer
    caused, told from the other side — so the scan carries on and only a head
    that found no words at all settles for what the first send carried."""
    wordless = records.prefixed(records.APP_STATE, records.PANE_SHOT)
    path = _transcript(projects_dir, "-home-a", "s1", "/home/a",
                       "2026-08-16T09:00:00Z", prompt=wordless)
    assert tasks_store.head(str(path))[2] == "pane screenshot"

    tasks_store.reset_cache()
    later = _transcript(projects_dir, "-home-b", "s2", "/home/b",
                        "2026-08-16T09:00:00Z", prompt=wordless)
    with open(later, "a", encoding="utf-8") as f:
        f.write(json.dumps({
            "type": "user", "cwd": "/home/b",
            "timestamp": "2026-08-16T09:01:00Z",
            "message": {"role": "user",
                        "content": [{"type": "text",
                                     "text": "actual words"}]}}) + "\n")
    assert tasks_store.head(str(later))[2] == "actual words"


def test_a_marker_title_is_shown_but_never_BANKED(projects_dir):
    """Bugbot, PR #1213: "marker titles freeze after later words".

    The head cache treats a resolved prompt as final — transcripts are
    append-only, so a head that found the first thing a human said can never be
    outdated by a later append. A MARKER is not that: "pane screenshot" is what
    the head shows while none of the sends so far has carried words, and the
    very next append can carry some. Banked as final it stayed the row's title
    for the life of the process, over everything the reader typed afterwards.

    So it is shown and not banked: the read is re-done on the next append, and
    the first real words replace it.
    """
    wordless = records.prefixed(records.APP_STATE, records.PANE_SHOT)
    path = _transcript(projects_dir, "-home-a", "s1", "/home/a",
                       "2026-08-16T09:00:00Z", prompt=wordless)
    assert tasks_store.head(str(path))[2] == "pane screenshot"

    # …and the reader types. NO `reset_cache()` here — that is the whole point:
    # the listing runs in one long-lived process and asks again as the file
    # grows.
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps({
            "type": "user", "cwd": "/home/a",
            "timestamp": "2026-08-16T09:01:00Z",
            "message": {"role": "user",
                        "content": [{"type": "text",
                                     "text": "make the header sticky"}]}}) + "\n")
    assert tasks_store.head(str(path))[2] == "make the header sticky"

    # A head that DID find words is still banked — the cheap path this cache
    # exists for is untouched.
    settled = tasks_store.head(str(path))
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps({
            "type": "user", "cwd": "/home/a",
            "timestamp": "2026-08-16T09:02:00Z",
            "message": {"role": "user",
                        "content": [{"type": "text", "text": "and now green"}]}}) + "\n")
    assert tasks_store.head(str(path))[2] == settled[2], "the FIRST words stay"


# ---- session_settings.json: what a conversation runs with -------------------


def test_a_recorded_pair_reads_back(state_dir):
    tasks_store.record_settings("sess-a", "haiku", "low")
    assert tasks_store.session_settings(
        tasks_store.settings_state(), "sess-a") == ("haiku", "low")


def test_only_the_fields_given_are_written(state_dir):
    """"Not saying" and "nothing" are different words, and they have to stay
    different: the spawn path records both fields, a pill pick records one, and
    they share the file."""
    tasks_store.record_settings("sess-a", "haiku", "low")
    tasks_store.record_settings("sess-a", model="opus")
    state = tasks_store.settings_state()
    assert tasks_store.session_settings(state, "sess-a") == ("opus", "low")
    tasks_store.record_settings("sess-a", effort="max")
    assert tasks_store.session_settings(
        tasks_store.settings_state(), "sess-a") == ("opus", "max")


def test_nothing_to_say_writes_nothing(state_dir):
    """An empty pair, and a conversation with no identity to key a record on —
    a `""` key would be a record every id-less caller overwrote in turn."""
    assert tasks_store.record_settings("sess-a") == {}
    assert tasks_store.record_settings("", "haiku", "low") == {}
    assert tasks_store.settings_state() == {}


def test_a_session_nobody_recorded_says_nothing(state_dir):
    """"" for both, which is what leaves the caller's own default speaking."""
    assert tasks_store.session_settings({}, "sess-a") == ("", "")
    assert tasks_store.session_settings({"sess-a": "not a record"}, "sess-a") \
        == ("", "")


def test_erasing_a_session_erases_what_it_ran_with(state_dir):
    """The conversation is gone, so the record has nothing left to be about —
    and left behind it would re-seed a new chat handed the same id."""
    tasks_store.record_settings("sess-a", "haiku", "low")
    tasks_store.record_settings("sess-b", "opus", "max")
    result = tasks_store.forget_session("sess-a")
    assert result["settings"] is True
    state = tasks_store.settings_state()
    assert tasks_store.session_settings(state, "sess-a") == ("", "")
    assert tasks_store.session_settings(state, "sess-b") == ("opus", "max")


def test_an_ai_title_round_trips_and_a_failure_keeps_the_old_text(state_dir):
    """Stable AI titles: the title rides on the session record beside the
    recap. A failed attempt (empty text) must not blank a title the row is
    already showing — it only stamps `failed_at`."""
    tasks_store.record_settings("sess-a", "haiku", "low")
    assert tasks_store.session_ai_title(tasks_store.settings_state(), "sess-a") is None
    tasks_store.record_ai_title("sess-a", "Fixing the login bug", 4, now=10.0)
    state = tasks_store.settings_state()
    assert tasks_store.session_settings(state, "sess-a") == ("haiku", "low")
    assert tasks_store.session_ai_title(state, "sess-a") == {
        "text": "Fixing the login bug", "at": 10.0, "turns": 4, "failed_at": 0.0}

    tasks_store.record_ai_title("sess-a", "", 7, now=20.0)  # a failed attempt
    got = tasks_store.session_ai_title(tasks_store.settings_state(), "sess-a")
    assert got["text"] == "Fixing the login bug"
    assert got["turns"] == 4 and got["at"] == 10.0 and got["failed_at"] == 20.0

    tasks_store.record_ai_title("sess-a", "Login bug and tests", 7, now=30.0)
    got = tasks_store.session_ai_title(tasks_store.settings_state(), "sess-a")
    assert got == {"text": "Login bug and tests", "at": 30.0, "turns": 7, "failed_at": 0.0}

    # A failure with nothing stored yet still leaves a record to cool down on.
    tasks_store.record_ai_title("sess-b", "", 1, now=5.0)
    got = tasks_store.session_ai_title(tasks_store.settings_state(), "sess-b")
    assert got["text"] == "" and got["failed_at"] == 5.0
    assert tasks_store.record_ai_title("", "x", 1) == {}

    tasks_store.forget_session("sess-a")
    assert tasks_store.session_ai_title(tasks_store.settings_state(), "sess-a") is None


def test_record_ai_title_started_at_drops_a_write_a_newer_job_beat(state_dir):
    """A job that started before the stored title was written is stale: a newer
    job finished first. Older stored row or no guard: written as before."""
    tasks_store.record_ai_title("s", "Newer title", 5, now=100.0)
    tasks_store.record_ai_title("s", "Stale title", 3, now=110.0, started_at=90.0)
    got = tasks_store.session_ai_title(tasks_store.settings_state(), "s")
    assert got["text"] == "Newer title" and got["at"] == 100.0

    tasks_store.record_ai_title("s", "Fresh title", 6, now=120.0, started_at=105.0)
    got = tasks_store.session_ai_title(tasks_store.settings_state(), "s")
    assert got["text"] == "Fresh title" and got["turns"] == 6

    tasks_store.record_ai_title("s", "Unguarded", 1, now=130.0)
    got = tasks_store.session_ai_title(tasks_store.settings_state(), "s")
    assert got["text"] == "Unguarded"  # a lower turn count still writes (scan reset)



# ------------------------------------------------- did the user say anything?
# `user_row_after` — the evidence a tombstone asks for before it lets a row
# come back (routers/tasks.py:_deleted). Read from the END of the transcript,
# because Claude Code's exit bookkeeping rewrites the file long after the last
# thing anybody typed.


def _rows(tmp_path, name, rows):
    path = tmp_path / name
    path.write_text("".join(json.dumps(r) + "\n" for r in rows))
    return str(path)


def _user_row(ts, text="hi"):
    return {"type": "user", "timestamp": ts, "uuid": "u-" + str(ts),
            "message": {"role": "user",
                        "content": [{"type": "text", "text": text}]}}


# The rows Claude Code 2.1.x appends as it exits: no timestamp anywhere, and
# not one of them is a `user` row.
_EXIT_ROWS = [
    {"type": "last-prompt", "prompt": "hi r1"},
    {"type": "ai-title", "aiTitle": "", "sessionId": "s"},
    {"type": "mode", "mode": "default"},
    {"type": "permission-mode", "permissionMode": "acceptEdits"},
    {"type": "atis-latch", "latched": False},
    {"type": "cost-state", "totalCostUsd": 0.01},
]

# 2026-08-16T09:00:00Z and 2026-08-16T11:00:00Z, the stamps used either side
# of a tombstone at 10:00.
_BEFORE = "2026-08-16T09:00:00Z"
_AFTER = "2026-08-16T11:00:00Z"
_AT = 1786874400.0  # 2026-08-16T10:00:00Z


def test_a_user_message_after_the_mark_is_evidence(tmp_path):
    path = _rows(tmp_path, "a.jsonl", [_user_row(_BEFORE), _user_row(_AFTER)])
    assert tasks_store.user_row_after(path, _AT) is True


def test_exit_bookkeeping_is_not_evidence(tmp_path):
    """THE BUG THIS EXISTS FOR: the file is newer than the tombstone and holds
    nothing but the rows Claude Code writes on its way out. None of them says
    when it happened, so none of them says anything happened."""
    path = _rows(tmp_path, "b.jsonl", _EXIT_ROWS)
    assert tasks_store.user_row_after(path, _AT) is False


def test_exit_bookkeeping_over_an_older_conversation_is_not_evidence(tmp_path):
    """The shape on disk after a real erase: the transcript comes back holding
    the old turn AND the exit rows. The walk skips the stampless rows and stops
    on the first stamp it can read, which is older than the mark."""
    path = _rows(tmp_path, "c.jsonl", [_user_row(_BEFORE)] + _EXIT_ROWS)
    assert tasks_store.user_row_after(path, _AT) is False


def test_an_assistant_row_after_the_mark_is_not_a_user_message(tmp_path):
    """A run that was still finishing writes rows of its own; the question is
    whether the USER said something, so the walk goes on past them — and stops
    on the older user row beneath."""
    path = _rows(tmp_path, "d.jsonl", [
        _user_row(_BEFORE),
        {"type": "assistant", "timestamp": _AFTER,
         "message": {"role": "assistant", "content": []}},
    ])
    assert tasks_store.user_row_after(path, _AT) is False


def test_the_mark_itself_is_not_after_it(tmp_path):
    """STRICTLY newer. A row written in the same instant as the tombstone is
    the delete's own moment, not news from after it."""
    path = _rows(tmp_path, "e.jsonl", [_user_row("2026-08-16T10:00:00Z")])
    assert tasks_store.user_row_after(path, _AT) is False


def test_a_multi_chunk_file_is_read_from_the_end(tmp_path):
    """The read walks backwards 64 KiB at a time. A transcript far bigger than
    one chunk, whose only newer user row is the last line, must be found — and
    found without the walk running off a chunk boundary mid-line."""
    filler = [_user_row(_BEFORE, "x" * 900) for _ in range(200)]
    path = _rows(tmp_path, "f.jsonl", filler + [_user_row(_AFTER)])
    assert os.path.getsize(path) > 64 * 1024
    assert tasks_store.user_row_after(path, _AT) is True


def test_a_multi_chunk_file_of_stampless_rows_answers_no(tmp_path):
    """The same size, with the newest rows carrying no timestamp at all: the
    walk has to cross every chunk boundary before it reaches the old stamp
    underneath, and still answer no."""
    filler = [{"type": "file-history-snapshot", "blob": "x" * 900}
              for _ in range(200)]
    path = _rows(tmp_path, "g.jsonl", [_user_row(_BEFORE)] + filler)
    assert os.path.getsize(path) > 64 * 1024
    assert tasks_store.user_row_after(path, _AT) is False


def test_an_empty_or_missing_transcript_is_no_evidence(tmp_path):
    empty = tmp_path / "h.jsonl"
    empty.write_text("")
    assert tasks_store.user_row_after(str(empty), _AT) is False
    missing = str(tmp_path / "nope.jsonl")
    assert tasks_store.user_row_after(missing, _AT) is False


def test_a_half_written_last_line_does_not_stop_the_walk(tmp_path):
    """A transcript caught mid-append: the tail is not JSON yet. It is skipped
    like any unreadable row, and the complete row above it still answers."""
    path = tmp_path / "i.jsonl"
    path.write_text(json.dumps(_user_row(_AFTER)) + "\n"
                    + '{"type": "user", "timesta')
    assert tasks_store.user_row_after(str(path), _AT) is True


def test_a_rewritten_file_is_read_again(tmp_path):
    """The answer is cached per (path, size, mtime, question). A transcript
    that SHRANK was replaced, and a cache keyed on its old size cannot answer
    for it — which is the case an erase-then-recreate produces."""
    path = _rows(tmp_path, "j.jsonl", [_user_row(_BEFORE), _user_row(_AFTER)])
    assert tasks_store.user_row_after(path, _AT) is True
    _rows(tmp_path, "j.jsonl", _EXIT_ROWS)
    assert tasks_store.user_row_after(path, _AT) is False


def test_a_replayed_older_row_does_not_hide_the_message_above_it(tmp_path):
    """TRANSCRIPTS ARE NOT SORTED. A compaction replays older rows after newer
    ones, and an attachment row can trail the send it belongs to — measured
    here, 381 user rows across 120 real transcripts have a later-positioned
    row with an older stamp. A walk that stopped at the first old row would
    leave a live conversation hidden."""
    path = _rows(tmp_path, "k.jsonl", [
        _user_row(_AFTER),
        {"type": "system", "timestamp": _BEFORE,
         "subtype": "compact_boundary"},
        _user_row(_BEFORE, "replayed"),
    ] + _EXIT_ROWS)
    assert tasks_store.user_row_after(path, _AT) is True


def test_the_walk_stops_once_it_is_safely_past_the_mark(tmp_path):
    """The slack is not infinite: a row stamped more than `_ORDER_SLACK`
    before the mark ends the walk, so a long transcript is not read whole.
    The newer row above that floor is deliberately never reached."""
    old = "2026-08-16T06:00:00Z"  # four hours before the mark
    path = _rows(tmp_path, "l.jsonl", [_user_row(_AFTER), _user_row(old)])
    assert tasks_store.user_row_after(path, _AT) is False


def test_a_tool_result_is_not_somebody_talking(tmp_path):
    """Claude Code files a tool's output as a `user` row too. A run still
    draining when the delete landed must not revive the row off its own tool
    results — the promise is that somebody SAID something."""
    path = _rows(tmp_path, "m.jsonl", [{
        "type": "user", "timestamp": _AFTER, "uuid": "u-tr",
        "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]},
    }])
    assert tasks_store.user_row_after(path, _AT) is False


def test_a_tool_result_next_to_words_still_counts(tmp_path):
    """Only an all-`tool_result` content says nothing."""
    path = _rows(tmp_path, "n.jsonl", [{
        "type": "user", "timestamp": _AFTER, "uuid": "u-mix",
        "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "t1", "content": "ok"},
            {"type": "text", "text": "and one more thing"}]},
    }])
    assert tasks_store.user_row_after(path, _AT) is True


def test_one_line_longer_than_a_chunk_is_read_whole(tmp_path):
    """A single row far bigger than `_TAIL_CHUNK` — real transcripts here hold
    one of 2.4 MiB. The pieces either side of every seek point are joined once,
    and the line still parses."""
    path = _rows(tmp_path, "o.jsonl", [_user_row(_BEFORE),
                                       _user_row(_AFTER, "x" * 300_000)])
    assert tasks_store.user_row_after(path, _AT) is True


def test_a_walk_that_runs_out_of_budget_gives_up_rather_than_guesses(
        tmp_path, monkeypatch):
    """`_TAIL_MAX` is the ceiling on the pathological case. Hitting it answers
    "no evidence", which is the caller's rule, not "revive"."""
    monkeypatch.setattr(tasks_store, "_TAIL_MAX", 1024)
    filler = [_user_row(_BEFORE, "x" * 900) for _ in range(50)]
    path = _rows(tmp_path, "p.jsonl", [_user_row(_AFTER)] + filler)
    assert tasks_store.user_row_after(path, _AT) is False


def test_a_file_whose_only_line_never_ends_is_still_read(tmp_path):
    """No newline anywhere: the backward walk reaches the file's start holding
    the whole line in hand, and that line is complete — nothing above it can
    close it. Dropping it read a one-row transcript as empty (found by fuzzing
    the walk against a naive reader)."""
    path = tmp_path / "q.jsonl"
    path.write_text(json.dumps(_user_row(_AFTER)))  # no trailing newline
    assert tasks_store.user_row_after(str(path), _AT) is True


# ------------------------------------------------------------- lease (B2)


def test_acquire_lease_blocking_creates_the_lease_file(state_dir):
    tasks_store.acquire_lease_blocking("duties")
    assert os.path.exists(os.path.join(state_dir, "duties"))


def test_the_lease_nests_under_the_branch_ref(state_dir, monkeypatch):
    """A worktree server (FUSED_RENDER_BRANCH set) must win its OWN lease —
    the scheduler's store is per branch (`storage.home_dir()`), so a lease
    shared with the desktop app left every branch's immediate task
    `upcoming` for ever. Baseline (no ref) stays exactly `STATE_DIR`."""
    from fused_render import _branch

    monkeypatch.setattr(_branch, "_CACHED_REF", None)
    monkeypatch.setenv("FUSED_RENDER_BRANCH", "Feat/X")
    assert tasks_store.duties_dir() == os.path.join(
        str(state_dir), "branches", "feat-x")
    tasks_store.acquire_lease_blocking("duties")
    assert os.path.exists(os.path.join(tasks_store.duties_dir(), "duties"))
    assert not os.path.exists(os.path.join(state_dir, "duties"))

    tasks_store.reset_leases_for_tests()
    monkeypatch.setattr(_branch, "_CACHED_REF", None)
    monkeypatch.setenv("FUSED_RENDER_BRANCH", "")
    assert tasks_store.duties_dir() == str(state_dir)


def test_a_lease_released_by_reset_can_be_won_again(state_dir):
    tasks_store.acquire_lease_blocking("duties")
    tasks_store.reset_leases_for_tests()
    tasks_store.acquire_lease_blocking("duties")
    assert "duties" in tasks_store._lease_handles


def test_acquire_lease_blocking_is_idempotent_for_the_same_holder(state_dir):
    tasks_store.acquire_lease_blocking("duties")
    tasks_store.acquire_lease_blocking("duties")  # must not re-block/re-touch


def test_acquire_lease_blocking_waits_for_a_real_rival_to_release(state_dir):
    """A second, independent flock on the same file — a real second open file
    description, the only thing that exercises an actual block — stands in
    for a rival process; `acquire_lease_blocking` on a background thread
    must sit there until it lets go, then return promptly once it does."""
    from tests import _lease_rival

    path = os.path.join(state_dir, "duties")
    rival = _lease_rival.hold(path)

    done = threading.Event()

    def _acquire():
        tasks_store.acquire_lease_blocking("duties")
        done.set()

    t = threading.Thread(target=_acquire)
    t.start()
    try:
        assert not done.wait(timeout=0.3)  # still blocked: rival holds it
        rival.close()  # releases the flock
        assert done.wait(timeout=2)  # now it can proceed
    finally:
        t.join(timeout=2)


def test_update_writes_through_a_tmp_file_and_replace(state_dir, monkeypatch):
    """Unlocked readers must never see a half-written store: the write goes to
    a sibling tmp file and lands with `os.replace`."""
    import os as _os

    seen = []
    real = _os.replace

    def spy(src, dst):
        with open(src, encoding="utf-8") as f:
            seen.append((src, dst, f.read()))
        return real(src, dst)

    monkeypatch.setattr(tasks_store.os, "replace", spy)
    tasks_store.record_ai_title("sess-a", "Fixed the login bug", 1, now=1.0)
    src, dst, body = seen[-1]
    assert src != dst and src.startswith(dst) and "Fixed the login bug" in body
    assert tasks_store.session_ai_title(tasks_store.settings_state(), "sess-a")["text"]


def test_record_settings_round_trips_permission():
    rec = tasks_store.record_settings("sid-1", permission="acceptEdits")
    assert rec["permission"] == "acceptEdits"
    # A later model-only write leaves it; junk is not stored.
    tasks_store.record_settings("sid-1", model="haiku", permission="bogus")
    state = tasks_store.settings_state()
    assert tasks_store.session_permission(state, "sid-1") == "acceptEdits"
    assert tasks_store.session_settings(state, "sid-1")[0] == "haiku"
    assert tasks_store.session_permission(state, "nope") == ""


def test_a_custom_title_rides_on_the_settings_record_and_goes_with_an_erase(state_dir):
    """The user's own name for a task is one more field on the session's
    record: it leaves model/effort alone, empty text clears it, and an erase
    takes the whole record."""
    tasks_store.record_settings("sess-a", "haiku", "low")
    assert tasks_store.session_title(tasks_store.settings_state(), "sess-a") == ""
    tasks_store.record_title("sess-a", "  Release prep  ")
    state = tasks_store.settings_state()
    assert tasks_store.session_title(state, "sess-a") == "Release prep"
    assert tasks_store.session_settings(state, "sess-a") == ("haiku", "low")
    assert tasks_store.session_title(state, "nobody") == ""

    tasks_store.record_title("sess-a", "   ")
    state = tasks_store.settings_state()
    assert tasks_store.session_title(state, "sess-a") == ""
    assert "custom_title" not in state["sess-a"]
    assert tasks_store.session_settings(state, "sess-a") == ("haiku", "low")

    tasks_store.record_title("sess-a", "Again")
    tasks_store.forget_session("sess-a")
    assert tasks_store.session_title(tasks_store.settings_state(), "sess-a") == ""


# ------------------------------------------------------------ breakouts.json
# A breakout (a research-only side chat forked from a chat) is never a task:
# the Tasks scan reads this store and drops its sessions.


def test_breakout_marks_round_trip(state_dir):
    assert tasks_store.breakout_state() == {}
    assert not tasks_store.is_breakout("sess-b")
    tasks_store.mark_breakout("sess-b")
    assert tasks_store.is_breakout("sess-b")
    assert not tasks_store.is_breakout("sess-a")
    assert "sess-b" in json.loads((state_dir / "breakouts.json").read_text())
    tasks_store.mark_breakout("sess-b")  # idempotent
    assert list(tasks_store.breakout_state()) == ["sess-b"]


def test_breakout_mark_ignores_an_empty_key(state_dir):
    tasks_store.mark_breakout("")
    assert tasks_store.breakout_state() == {}
    assert not tasks_store.is_breakout("")


# ---------------------------------------------------------------- favourites


def test_a_star_is_recorded_open_by_default_and_keeps_its_first_stamp(state_dir):
    out = tasks_store.set_favourite("a", True, now=100.0)
    assert out == {"starred": True, "open": True, "changed": ["a"]}
    assert tasks_store.favourite_of(tasks_store.favourites_state(), "a") == (True, True)

    again = tasks_store.set_favourite("a", True, open=False, now=200.0)
    assert again["open"] is False
    rec = json.loads((state_dir / "favourites.json").read_text())["a"]
    assert rec == {"at": 100.0, "open": False}, "the original `at` stands"


def test_at_most_one_favourite_is_open_at_a_time(state_dir):
    tasks_store.set_favourite("a", True, now=1.0)
    out = tasks_store.set_favourite("b", True, open=True, now=2.0)
    assert sorted(out["changed"]) == ["a", "b"], "both flipped, both reported"
    state = tasks_store.favourites_state()
    assert tasks_store.favourite_of(state, "a") == (True, False)
    assert tasks_store.favourite_of(state, "b") == (True, True)

    # Starring one closed leaves the open one alone.
    out = tasks_store.set_favourite("c", True, open=False, now=3.0)
    assert out["changed"] == ["c"]
    state = tasks_store.favourites_state()
    assert tasks_store.favourite_of(state, "b") == (True, True)


def test_unstarring_removes_the_record(state_dir):
    tasks_store.set_favourite("a", True)
    out = tasks_store.set_favourite("a", False)
    assert out == {"starred": False, "open": False, "changed": ["a"]}
    assert tasks_store.favourite_of(tasks_store.favourites_state(), "a") == (False, False)
    assert tasks_store.set_favourite("a", False)["changed"] == []


def test_a_corrupt_favourite_record_reads_tolerantly(state_dir):
    (state_dir / "favourites.json").write_text(json.dumps(
        {"junk": "x", "odd": {"at": "nope", "open": "yes"}, "ok": {"at": 1, "open": True}}))
    state = tasks_store.favourites_state()
    assert tasks_store.favourite_of(state, "junk") == (False, False)
    assert tasks_store.favourite_of(state, "odd") == (True, False)
    assert tasks_store.favourite_of(state, "missing") == (False, False)
    # And opening another closes the good one without tripping on the bad ones.
    out = tasks_store.set_favourite("new", True, open=True, now=5.0)
    assert out["changed"] == ["new", "ok"]
    (state_dir / "favourites.json").write_text("not json")
    assert tasks_store.favourites_state() == {}


def test_a_plain_star_opens_its_card_and_closes_the_other(state_dir):
    """`open` not given: a star you just pressed is a card you want to see —
    it opens, and the favourite that was open closes."""
    tasks_store.set_favourite("a", True, now=1.0)
    out = tasks_store.set_favourite("b", True, now=2.0)
    assert out == {"starred": True, "open": True, "changed": ["b", "a"]}
    state = tasks_store.favourites_state()
    assert tasks_store.favourite_of(state, "a") == (True, False)
    assert tasks_store.favourite_of(state, "b") == (True, True)
    # Re-starring the open one keeps it open and moves nothing.
    assert tasks_store.set_favourite("b", True) == {"starred": True, "open": True, "changed": []}
    # Starring with `open=False` is the way to mark without opening.
    out = tasks_store.set_favourite("c", True, open=False, now=3.0)
    assert out["open"] is False and out["changed"] == ["c"]
    assert tasks_store.favourite_of(tasks_store.favourites_state(), "b") == (True, True)


def test_an_explicit_open_star_closes_the_others(state_dir):
    tasks_store.set_favourite("a", True, now=1.0)
    out = tasks_store.set_favourite("b", True, open=True, now=2.0)
    assert out["open"] is True and sorted(out["changed"]) == ["a", "b"]
    state = tasks_store.favourites_state()
    assert tasks_store.favourite_of(state, "a") == (True, False)
    assert tasks_store.favourite_of(state, "b") == (True, True)


def test_force_closed_records_the_star_closed_whatever_was_asked(state_dir):
    tasks_store.set_favourite("a", True, now=1.0)
    out = tasks_store.set_favourite("b", True, open=True, force_closed=True)
    assert out == {"starred": True, "open": False, "changed": ["b"]}
    state = tasks_store.favourites_state()
    assert tasks_store.favourite_of(state, "a") == (True, True), "others untouched"
    assert tasks_store.favourite_of(state, "b") == (True, False)


def test_a_corrupt_favourites_file_is_moved_aside_not_overwritten(state_dir):
    bad = "{\"a\": {\"at\": 1, \"open\": tru"
    (state_dir / "favourites.json").write_text(bad)
    assert tasks_store.favourites_state() == {}, "reads as empty"
    assert list(state_dir.glob("favourites.json.corrupt-*")) == [], \
        "a read never moves it"
    out = tasks_store.set_favourite("b", True, now=2.0)
    assert out["starred"] is True
    aside = list(state_dir.glob("favourites.json.corrupt-*"))
    assert len(aside) == 1
    assert aside[0].read_text() == bad, "the old bytes are kept"
    assert json.loads((state_dir / "favourites.json").read_text()) == {
        "b": {"at": 2.0, "open": True}}
    # Once: the fresh file parses, so the next write moves nothing.
    tasks_store.set_favourite("c", True, now=3.0)
    assert len(list(state_dir.glob("favourites.json.corrupt-*"))) == 1


def test_a_non_dict_favourites_file_counts_as_corrupt(state_dir):
    (state_dir / "favourites.json").write_text("[1, 2]")
    tasks_store.set_favourite("a", True, now=1.0)
    aside = list(state_dir.glob("favourites.json.corrupt-*"))
    assert len(aside) == 1 and aside[0].read_text() == "[1, 2]"


def test_a_corrupt_file_with_nothing_to_write_is_left_alone(state_dir):
    (state_dir / "favourites.json").write_text("not json")
    out = tasks_store.set_favourite("a", False)
    assert out["changed"] == []
    assert (state_dir / "favourites.json").read_text() == "not json"
    assert list(state_dir.glob("favourites.json.corrupt-*")) == []


def test_a_failed_read_refuses_the_write_and_moves_nothing(state_dir,
                                                         monkeypatch):
    """A PermissionError (EMFILE, EIO) reading the store is not a corrupt
    file: `_update` raises, the file is untouched, nothing is set aside —
    and a plain read still answers {}."""
    good = json.dumps({"a": {"at": 1.0, "open": True}})
    path = state_dir / "favourites.json"
    path.write_text(good)
    real_open = open

    def flaky_open(file, mode="r", *a, **k):
        if str(file) == str(path) and "r" in mode and "+" not in mode:
            raise PermissionError(13, "Permission denied", str(file))
        return real_open(file, mode, *a, **k)

    with monkeypatch.context() as m:
        m.setattr(tasks_store, "open", flaky_open, raising=False)
        with pytest.raises(PermissionError):
            tasks_store.set_favourite("b", True, now=2.0)
        assert tasks_store.favourites_state() == {}
    assert path.read_text() == good
    assert list(state_dir.glob("favourites.json.corrupt-*")) == []
    assert not (state_dir / "favourites.json.tmp").exists()


def test_a_corrupt_file_that_cannot_be_set_aside_is_not_overwritten(
        state_dir, monkeypatch):
    """The set-aside's `os.replace` failing refuses the write: the corrupt
    bytes stay under the live name, nothing is set aside, no tmp is left."""
    bad = "{\"a\": {\"at\": 1, \"open\": tru"
    path = state_dir / "favourites.json"
    path.write_text(bad)
    real_replace = os.replace

    def refusing_replace(src, dst, *a, **k):
        if ".corrupt-" in str(dst):
            raise PermissionError(13, "Permission denied", str(dst))
        return real_replace(src, dst, *a, **k)

    monkeypatch.setattr(tasks_store.os, "replace", refusing_replace)
    with pytest.raises(OSError):
        tasks_store.set_favourite("b", True, now=2.0)
    assert path.read_text() == bad
    assert list(state_dir.glob("favourites.json.corrupt-*")) == []
    assert not (state_dir / "favourites.json.tmp").exists()


def test_an_empty_favourites_file_is_empty_not_corrupt(state_dir):
    (state_dir / "favourites.json").write_text("")
    assert tasks_store.favourites_state() == {}
    tasks_store.set_favourite("a", True, now=1.0)
    assert list(state_dir.glob("favourites.json.corrupt-*")) == []
    assert json.loads((state_dir / "favourites.json").read_text()) == {
        "a": {"at": 1.0, "open": True}}


def test_an_update_only_call_on_an_unstarred_key_is_a_no_op(state_dir):
    out = tasks_store.set_favourite("a", None, True)
    assert out == {"starred": False, "open": False, "changed": []}
    assert tasks_store.favourites_state() == {}
    assert not (state_dir / "favourites.json").exists(), "nothing written"


def test_an_update_only_call_flips_open_and_closes_the_others(state_dir):
    tasks_store.set_favourite("a", True, now=1.0)
    tasks_store.set_favourite("b", True, open=False, now=2.0)
    out = tasks_store.set_favourite("b", None, True)
    assert out["starred"] is True and out["open"] is True
    assert sorted(out["changed"]) == ["a", "b"]
    state = tasks_store.favourites_state()
    assert tasks_store.favourite_of(state, "a") == (True, False)
    assert tasks_store.favourite_of(state, "b") == (True, True)
    assert state["b"]["at"] == 2.0, "update-only never re-stamps"

    out = tasks_store.set_favourite("b", None, False)
    assert out == {"starred": True, "open": False, "changed": ["b"]}
    assert tasks_store.favourite_of(tasks_store.favourites_state(), "b") == (True, False)


def test_favourite_at_is_the_star_stamp_and_never_a_non_finite_number(state_dir):
    """The rail sorts favourites by `favourite_at` (newest star first); a
    record's stamp survives the card's open/close writes, and a NaN / inf
    stamp on disk reads as None rather than breaking the pulse's JSON."""
    tasks_store.set_favourite("a", True, now=100.0)
    state = tasks_store.favourites_state()
    assert tasks_store.favourite_at(state, "a") == 100.0
    assert tasks_store.favourite_at(state, "missing") is None
    tasks_store.set_favourite("a", None, open=False, now=200.0)
    assert tasks_store.favourite_at(tasks_store.favourites_state(), "a") == 100.0
    assert tasks_store.favourite_at({"n": {"at": float("nan")}}, "n") is None
    assert tasks_store.favourite_at({"i": {"at": float("inf")}}, "i") is None
    assert tasks_store.favourite_at({"s": {"at": "soon"}}, "s") is None


def test_read_count_does_not_depend_on_the_order_of_the_read_ids():
    # T813 (2026-12-10): floor 1, then MSG-004…MSG-029 read and MSG-002/003 not.
    # The count compared each id with the running tally, so an id met after the
    # tally had passed it was skipped, and how many were depended on the set's
    # iteration order: the row said 8 unread while the thread showed none.
    ids = [f"MSG-{n:03d}" for n in range(4, 30)]
    for order in (ids, list(reversed(ids)), ids[10:] + ids[:10]):
        state = {"t": {"read_floor": 1, "read_ids": order}}
        assert tasks_store.read_count(state, "t", 31) == 1 + 26
    # Ids past the thread's end and duplicates of the floor count nothing.
    state = {"t": {"read_floor": 3, "read_ids": ["MSG-002", "MSG-005", "MSG-040"]}}
    assert tasks_store.read_count(state, "t", 10) == 4
