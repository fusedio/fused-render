"""What a canvas's next learning run reads (`characters/sources.py`): the conversations noted or found, the
notes tasks sent, and the lessons waiting for the cross-canvas run."""
from _characters_conftest import *  # noqa: F401,F403
import os
import time

import pytest

from fused_render.characters import sources, store
from fused_render.characters import home as hm


@pytest.fixture
def world():
    c = make_character()
    r, clone = resident_in(c)
    return c, r, clone


def _sources(r):
    return store.res_state(r)["sources"]


def _learned(r, sid, line, at=None):
    """Mark conversation `sid` as learned from up to `line` (what `_land_digest` records)."""
    def fn(d):
        d["sources"][sid].update(line=line, waiting=False, **({"at": at} if at is not None else {}))
    store.change_res_state(r, fn)


# --------------------------------------------------------------------- note ---
def test_note_records_a_pointer_to_the_conversation_never_a_copy(world):
    _, r, clone = world
    p = write_transcript(clone, "task-1", [user("Fix the join"), said("Done.")])
    before = time.time()
    sources.note(r, "task-1", clone, "task")
    (rec,) = _sources(r).values()
    assert rec == {"path": p, "line": 0, "kind": "task", "title": "Fix the join", "at": rec["at"], "waiting": True}
    assert before <= rec["at"] <= time.time()
    assert list(_sources(r)) == ["task-1"]


def test_note_of_a_session_without_a_transcript_records_nothing(world):
    _, r, clone = world
    sources.note(r, "ghost", clone, "task")
    assert _sources(r) == {} and sources.count(r) == 0


def test_a_second_note_keeps_the_watermark_and_makes_it_wait_again(world):
    _, r, clone = world
    write_transcript(clone, "task-1", [user("Fix the join"), said("Done.")])
    sources.note(r, "task-1", clone, "task")
    _learned(r, "task-1", 2, at=1.0)
    write_transcript(clone, "task-1", [user("And the legend?"), said("Done too.")], mode="a")
    sources.note(r, "task-1", r.home, "chat")  # whatever the second call says, the record is the first one's
    rec = _sources(r)["task-1"]
    assert (rec["line"], rec["kind"], rec["title"], rec["waiting"]) == (2, "task", "Fix the join", True)
    assert rec["at"] > 1.0 and len(_sources(r)) == 1


def test_a_chat_turn_is_noted_from_the_resident_s_own_folder(world):
    _, r, _ = world
    p = write_transcript(r.home, "chat-1", [user("<terminal-hint>{}</terminal-hint>\nWhat is in this canvas?")])
    sources.note(r, "chat-1", r.home, "chat")
    rec = _sources(r)["chat-1"]
    assert (rec["path"], rec["kind"], rec["title"]) == (p, "chat", "What is in this canvas?")


def _turns(ids):
    """A conversation whose rows carry these `uuid`s, a user turn and a reply in turn."""
    return [(user if i % 2 == 0 else said)(f"message {u}", uuid=u) for i, u in enumerate(ids)]


def test_a_fork_is_read_from_where_it_leaves_its_parent(world):
    """A fork starts as a copy of its parent (the same messages, by `uuid`): those lines are the parent's to be
    learned from, once."""
    _, r, clone = world
    write_transcript(clone, "parent", _turns("abcd"))
    sources.note(r, "parent", clone, "task")
    write_transcript(clone, "fork", _turns("abcd") + [user("Try it another way", uuid="x"), said("Ok.", uuid="y")])
    sources.note(r, "fork", clone, "task")
    got = _sources(r)
    assert (got["parent"]["line"], got["fork"]["line"]) == (0, 4)
    assert got["fork"]["title"] == "message a" and got["fork"]["waiting"] is True
    # A conversation that shares nothing starts at its beginning.
    write_transcript(clone, "other", _turns("pq"))
    sources.note(r, "other", clone, "task")
    assert _sources(r)["other"]["line"] == 0


def test_only_a_conversation_in_the_same_folder_can_be_a_fork_s_parent(world):
    _, r, clone = world
    write_transcript(clone, "parent", _turns("abcd"))
    sources.note(r, "parent", clone, "task")
    write_transcript(r.home, "chat-1", _turns("abcd") + [user("more", uuid="x")])
    sources.note(r, "chat-1", r.home, "chat")
    assert _sources(r)["chat-1"]["line"] == 0


def test_a_breakout_is_never_a_conversation_to_learn_from(world, monkeypatch):
    """A side chat off a task: a detour of a conversation that is learned from itself."""
    from fused_render import tasks_store

    _, r, clone = world
    monkeypatch.setattr(tasks_store, "is_breakout", lambda sid: sid == "side")
    write_transcript(clone, "side", [user("Quick question"), said("Answer.")])
    write_transcript(clone, "task-1", [user("Fix the join"), said("Done.")])
    sources.note(r, "side", clone, "task")
    assert _sources(r) == {}
    sources.discover(r, force=True)
    assert list(_sources(r)) == ["task-1"] and sources.count(r) == 1


def test_a_breakout_look_up_that_fails_costs_nothing(world, monkeypatch):
    from fused_render import tasks_store

    _, r, clone = world
    monkeypatch.setattr(tasks_store, "is_breakout", lambda sid: 1 / 0)
    write_transcript(clone, "task-1", [user("Fix the join")])
    write_transcript(clone, "task-2", [user("Add a legend")])
    sources.note(r, "task-1", clone, "task")
    sources.discover(r, force=True)
    assert sorted(_sources(r)) == ["task-1", "task-2"]  # cannot tell: it is a conversation


# ------------------------------------------------------------------ discover ---
def test_discover_finds_conversations_nobody_noted_in_both_folders(world):
    _, r, clone = world
    chat = write_transcript(r.home, "chat-1", [user("What is in this canvas?"), said("Three nodes.")], age=300)
    task = write_transcript(clone, "task-1", [user("Fix the join"), said("Done.")], age=200)
    sources.discover(r)
    got = _sources(r)
    assert set(got) == {"chat-1", "task-1"}
    assert got["chat-1"] == {"path": chat, "line": 0, "kind": "chat", "title": "What is in this canvas?",
                             "at": os.path.getmtime(chat), "waiting": True}
    assert got["task-1"] == {"path": task, "line": 0, "kind": "task", "title": "Fix the join",
                             "at": os.path.getmtime(task), "waiting": True}


def test_discover_ignores_a_session_in_which_nobody_spoke(world):
    _, r, clone = world
    write_transcript(clone, "helper", [said("A helper's own words."), tool("Bash", command="ls")])
    write_transcript(clone, "meta", [user("an internal reminder", isMeta=True), said("ok")])
    write_transcript(clone, "empty", [])
    with open(os.path.join(os.path.dirname(write_transcript(clone, "real", [user("Hello")])), "notes.txt"), "w") as fh:
        fh.write("not a transcript")
    sources.discover(r)
    assert list(_sources(r)) == ["real"]


def test_discover_leaves_a_transcript_that_is_still_being_written(world):
    _, r, clone = world
    write_transcript(clone, "live", [user("Working on it")], age=0)  # touched this second
    sources.discover(r)
    assert _sources(r) == {}
    write_transcript(clone, "live", [user("Working on it")], age=30)
    sources.discover(r, force=True)
    assert list(_sources(r)) == ["live"]


def test_discover_reads_a_canvas_s_recent_past_not_its_whole_history(world):
    _, r, clone = world
    write_transcript(clone, "ancient", [user("Long ago")], age=sources.LOOKBACK_S + 3600)
    write_transcript(clone, "recent", [user("Last week")], age=sources.LOOKBACK_S - 3600)
    sources.discover(r)
    assert list(_sources(r)) == ["recent"]


def test_discover_marks_a_learned_conversation_again_once_something_was_said(world):
    _, r, clone = world
    p = write_transcript(clone, "task-1", [user("Fix the join"), said("Done.")], age=500)
    sources.discover(r)
    _learned(r, "task-1", 2)
    # Longer, but only bookkeeping since: nothing new to learn from.
    write_transcript(clone, "task-1", [{"type": "summary", "summary": "s"}, {"type": "last-prompt"}], mode="a", age=300)
    sources.discover(r, force=True)
    assert _sources(r)["task-1"]["waiting"] is False
    # The user came back to it.
    write_transcript(clone, "task-1", [user("One more thing"), said("Sure.")], mode="a", age=100)
    sources.discover(r, force=True)
    rec = _sources(r)["task-1"]
    assert (rec["waiting"], rec["line"], rec["kind"], rec["at"]) == (True, 2, "task", os.path.getmtime(p))
    assert rec["title"] == "Fix the join"


def test_discover_does_not_touch_a_conversation_already_waiting(world):
    _, r, clone = world
    write_transcript(clone, "task-1", [user("Fix the join")], age=500)
    sources.note(r, "task-1", clone, "task")
    before = dict(_sources(r)["task-1"])
    sources.discover(r, force=True)
    assert _sources(r)["task-1"] == before


def test_discover_asks_the_disk_at_most_once_in_a_while(world):
    _, r, clone = world
    sources.discover(r)  # nothing there; the look is remembered
    write_transcript(clone, "task-1", [user("Fix the join")])
    sources.discover(r)
    assert _sources(r) == {}  # asked again too soon: not looked at
    sources.discover(r, force=True)
    assert list(_sources(r)) == ["task-1"]


def test_discover_takes_the_newest_conversations_of_a_long_history(world, monkeypatch):
    _, r, clone = world
    monkeypatch.setattr(sources, "DISCOVER_MAX", 3)
    for i in range(6):
        write_transcript(clone, f"task-{i}", [user(f"Job {i}")], age=1000 - i * 100)  # task-5 is the newest
    sources.discover(r)
    assert sorted(_sources(r)) == ["task-3", "task-4", "task-5"]


def test_discover_reads_a_fork_from_where_it_leaves_its_parent(world):
    _, r, clone = world
    write_transcript(clone, "parent", _turns("abcd"), age=500)
    write_transcript(clone, "fork", _turns("abcd") + [user("Another way", uuid="x")], age=300)
    write_transcript(clone, "apart", _turns("pq"), age=200)
    sources.discover(r)  # both found in one look: the older one is known by the time the fork is recorded
    got = _sources(r)
    assert (got["parent"]["line"], got["fork"]["line"], got["apart"]["line"]) == (0, 4, 0)
    assert all(rec["waiting"] for rec in got.values())


def test_discover_leaves_the_learning_run_s_own_session_alone(world):
    _, r, clone = world
    write_transcript(r.home, "run-sess", [user("Time to learn from the canvas alpha.")])
    write_transcript(r.home, "chat-1", [user("Hello")])
    store.change_res_state(r, lambda d: d.update(run={"session": "run-sess", "dir": "/x", "started": 1.0}))
    sources.discover(r)
    assert list(_sources(r)) == ["chat-1"]


def test_discover_survives_a_canvas_folder_that_is_gone(world):
    import shutil

    _, r, clone = world
    write_transcript(r.home, "chat-1", [user("Hello")])
    shutil.rmtree(clone)
    sources.discover(r)
    assert list(_sources(r)) == ["chat-1"]


# -------------------------------------------------------------------- notes ---
def test_a_note_is_a_file_in_the_inbox(world):
    _, r, _ = world
    name = sources.add_note(r, 'Note from task "Fix the join"', "  Always join on osm_id.\n")
    assert sources._NAME.match(name) and name.endswith(".md")
    assert open(os.path.join(r.home, "inbox", name)).read() == \
        '# Note from task "Fix the join"\n\nAlways join on osm_id.\n'
    (got,) = sources.notes(r)
    assert got == {"name": name, "title": 'Note from task "Fix the join"', "text": "Always join on osm_id.",
                   "at": os.path.getmtime(os.path.join(r.home, "inbox", name))}


def test_notes_are_listed_oldest_first_and_only_the_inbox_s_own_files(world):
    _, r, _ = world
    inbox = os.path.join(r.home, "inbox")
    for name, text in (("20261202-090000-bbbbbb.md", "# Second\n\ntwo\n"), ("20261201-090000-aaaaaa.md", "# First\n\none\n"),
                       ("20261203-090000-cccccc.md", "no heading at all\n"), (".tmp-half", "x"), ("notes.txt", "x")):
        hm.write_text(os.path.join(inbox, name), text)
    got = sources.notes(r)
    assert [(n["name"][:8], n["title"], n["text"]) for n in got] == [
        ("20261201", "First", "one"), ("20261202", "Second", "two"), ("20261203", "no heading at all", "")]
    assert sources.count(r) == 3


def test_a_note_is_capped(world):
    _, r, _ = world
    sources.add_note(r, "Note", "x" * (sources.NOTE_MAX + 500))
    assert len(sources.notes(r)[0]["text"]) == sources.NOTE_MAX


def test_notes_of_a_resident_without_an_inbox():
    c = make_character()
    r = store.Resident(id="gone", character=c.id, home=os.path.join(c.home, "residents", "gone"), place={})
    assert sources.notes(r) == [] and sources.count(r) == 0 and sources.waiting(r) == []


# ------------------------------------------------------------------ waiting ---
def test_waiting_lists_conversations_and_notes_newest_first(world):
    _, r, clone = world
    write_transcript(clone, "task-1", [user("Fix the join")], age=400)
    write_transcript(r.home, "chat-1", [user("What is in this canvas?")], age=200)
    name = sources.add_note(r, 'Note from task "Fix the join"', "Always join on osm_id.")
    stamp = time.time() - 300
    os.utime(os.path.join(r.home, "inbox", name), (stamp, stamp))
    got = sources.waiting(r)
    assert [(x["kind"], x["title"]) for x in got] == [("chat", "What is in this canvas?"),
                                                      ("note", 'Note from task "Fix the join"'),
                                                      ("task", "Fix the join")]
    assert [x["at"] for x in got] == sorted((x["at"] for x in got), reverse=True)
    assert sources.count(r) == 3
    assert [cv["sid"] for cv in sources.conversations(r)] == ["task-1", "chat-1"]  # oldest first, for the run


def test_a_learned_conversation_no_longer_waits(world):
    _, r, clone = world
    write_transcript(clone, "task-1", [user("Fix the join")])
    write_transcript(clone, "task-2", [user("Add a legend")])
    sources.discover(r)
    assert sources.count(r) == 2
    _learned(r, "task-1", 1)
    assert sources.count(r) == 1 and [x["title"] for x in sources.waiting(r)] == ["Add a legend"]


def test_a_conversation_whose_transcript_is_gone_is_not_read(world):
    _, r, clone = world
    p = write_transcript(clone, "task-1", [user("Fix the join")])
    sources.note(r, "task-1", clone, "task")
    os.remove(p)
    assert sources.conversations(r) == [] and sources.waiting(r) == []


def test_a_record_whose_transcript_is_gone_stops_waiting(world):
    """Claude Code prunes old transcripts and a clone can be removed: the record stays (its watermark), the count
    does not."""
    _, r, clone = world
    p = write_transcript(clone, "task-1", [user("Fix the join")])
    write_transcript(clone, "task-2", [user("Add a legend")])
    sources.note(r, "task-1", clone, "task")
    sources.note(r, "task-2", clone, "task")
    sources.add_note(r, "Note", "Always join on osm_id.")
    assert sources.count(r) == 3
    os.remove(p)
    assert sources.count(r) == 2 and [cv["sid"] for cv in sources.conversations(r)] == ["task-2"]
    assert _sources(r)["task-1"]["waiting"] is False and _sources(r)["task-2"]["waiting"] is True
    assert [x["title"] for x in sources.waiting(r) if x["kind"] != "note"] == ["Add a legend"]


def test_a_record_pointing_outside_the_resident_s_two_folders_is_never_read(world, tmp_path):
    """`state.json` is in a folder the resident's own session can write: a record there cannot make a learning
    run read some other file."""
    c, r, clone = world
    other, beta = resident_in(c, "beta")
    secret = write_lines(str(tmp_path / "private" / "secret.jsonl"), [user("The password is hunter2")])
    elsewhere = write_transcript(str(tmp_path), "proj-1", [user("Another project's conversation")])
    neighbour = write_transcript(beta, "beta-task", [user("A task on another canvas")])
    mine = write_transcript(clone, "task-1", [user("Fix the join")])
    chat = write_transcript(r.home, "chat-1", [user("Hello")])
    inside = os.path.join(os.path.dirname(mine), "sub", "deep.jsonl")
    write_lines(inside, [user("Below the folder is not in it")])

    def forge(d):
        for sid, path in (("secret", secret), ("proj-1", elsewhere), ("beta-task", neighbour), ("deep", inside),
                          ("task-1", mine), ("chat-1", chat), ("no-path", ""), ("up", os.path.join(
                              os.path.dirname(mine), "..", os.path.basename(os.path.dirname(elsewhere)), "proj-1.jsonl"))):
            d["sources"][sid] = {"path": path, "line": 0, "kind": "task", "title": "x", "at": 1.0, "waiting": True}
    store.change_res_state(r, forge)
    assert sources._folders(r) == [os.path.dirname(chat), os.path.dirname(mine)]
    assert sorted(cv["sid"] for cv in sources.conversations(r)) == ["chat-1", "task-1"]
    assert sources.count(r) == 2 and len(sources.waiting(r)) == 2
    waiting = {sid: rec["waiting"] for sid, rec in _sources(r).items()}
    assert waiting == {"secret": False, "proj-1": False, "beta-task": False, "deep": False, "no-path": False,
                       "up": False, "task-1": True, "chat-1": True}
    assert [cv["sid"] for cv in sources.conversations(other)] == ["beta-task"]  # the neighbour's own, untouched


def test_a_canvas_whose_clone_was_removed_still_learns_from_its_chat(world):
    import shutil

    _, r, clone = world
    chat = write_transcript(r.home, "chat-1", [user("Hello")])
    sources.note(r, "chat-1", r.home, "chat")
    shutil.rmtree(clone)
    assert "chat-1" in [cv["sid"] for cv in sources.conversations(r)]
    assert os.path.dirname(chat) in sources._folders(r)


def test_a_waiting_conversation_survives_a_moment_without_the_clone_folder(world):
    """A transcript is in Claude Code's store, not in the clone: a clone folder that is away for a moment (moved
    and moved back, pulled again) must not drop what was waiting to be learned from, whichever page asked for the
    count meanwhile."""
    _, r, clone = world
    task = write_transcript(clone, "task-1", [user("Fix the join"), said("Done.")])
    sources.note(r, "task-1", clone, "task")
    assert sources._folders(r)[1] == os.path.dirname(task)
    os.rename(clone, clone + ".away")
    sources.count(r)  # what every page's poll asks
    os.rename(clone + ".away", clone)
    assert [cv["sid"] for cv in sources.conversations(r)] == ["task-1"]


def test_title_names_a_turn_by_the_newest_thing_the_user_typed(world):
    _, r, clone = world
    write_transcript(clone, "task-1", [user("Fix the join"), said("Done."), user("Now   add a\nlegend"), said("Ok.")])
    sources.note(r, "task-1", clone, "task")
    assert sources.title(r, "task-1") == "Now add a legend"
    write_transcript(clone, "task-1", [user("w" * 200)], mode="a")
    assert sources.title(r, "task-1") == "w" * 60 + "…"
    assert sources.title(r, "unknown") == "a chat"


# ------------------------------------------------------------------ lessons ---
def test_lessons_are_the_files_canvases_sent_up(world):
    c, _, _ = world
    assert sources.lessons(c) == []
    folder = os.path.join(c.home, "lessons")
    hm.write_text(os.path.join(folder, "20261202-010000-r2.md"),
                  "# Lessons from the canvas beta (2026-12-02)\n\n- [worked] Check the CRS before a join.\n")
    hm.write_text(os.path.join(folder, "20261201-010000-r1.md"),
                  "# Lessons from the canvas alpha (2026-12-01)\n\n- [user] Always use parquet.\n- [here] Use EPSG:4326.\n")
    hm.write_text(os.path.join(folder, "20261203-010000-r3.md"), "no header\n- [user] x\n")
    hm.write_text(os.path.join(folder, ".tmp-zz"), "half")
    got = sources.lessons(c)
    assert [(x["file"], x["canvas"], x["text"]) for x in got] == [
        ("20261201-010000-r1.md", "alpha", "- [user] Always use parquet.\n- [here] Use EPSG:4326."),
        ("20261202-010000-r2.md", "beta", "- [worked] Check the CRS before a join."),
        ("20261203-010000-r3.md", "", "- [user] x")]
    assert all(x["at"] > 0 for x in got)
    # The ones already read are another folder of the same files.
    archive = os.path.join(c.home, "lessons-archive")
    hm.write_text(os.path.join(archive, "20261101-010000-r1.md"), "# Lessons from the canvas alpha\n\n- [here] Old.\n")
    assert [(x["canvas"], x["text"]) for x in sources.lessons(c, archive)] == [("alpha", "- [here] Old.")]
    assert sources.lessons(c, os.path.join(c.home, "nope")) == []
    # The header names the kind of place in its own word; any kind reads back.
    assert [x["kind"] for x in got] == ["canvas", "canvas", ""]
    hm.write_text(os.path.join(archive, "20261102-010000-r9.md"), "# Lessons from the project my site (2026-11-02)\n\n- [user] y\n")
    assert [(x["kind"], x["canvas"]) for x in sources.lessons(c, archive)] == [("canvas", "alpha"), ("project", "my site")]
