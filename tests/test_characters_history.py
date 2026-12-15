"""A character's history (`characters/history.py`): the commits only the app makes, the Learned feed read off
them, and what a clean turn of any session means to a character (`turn_ended`)."""
from _characters_conftest import *  # noqa: F401,F403
from _characters_conftest import needs_git
import os

import pytest

from fused_render.characters import history, learn, paths, sources, store
from fused_render.characters import home as hm

pytestmark = needs_git


@pytest.fixture
def world():
    c = make_character()
    r, clone = resident_in(c)
    return c, r, clone


def _put(home, rel, text):
    hm.write_text(os.path.join(home, rel), text)


# ------------------------------------------------------------------- commit ---
def test_commit_takes_only_what_it_is_pointed_at(world):
    c, r, _ = world
    rel = os.path.relpath(r.home, c.home)
    assert history.commit(c.home, "Nothing changed") is False
    _put(c.home, "memory.md", "- [1 · 2026-12-01] A fact.\n")
    _put(r.home, "memory.md", "- [1 · 2026-12-01] A canvas fact.\n")
    assert history.commit(c.home, "You edited what it knows across canvases", ["memory.md"]) is True
    assert dirty(c.home) == [f" M {rel}/memory.md"]  # the resident's edit is not part of that change
    assert history.commit(c.home, "Chat in alpha: remember this", [rel]) is True
    assert dirty(c.home) == [] and history.commit(c.home, "Again", [rel]) is False
    assert subjects(c.home)[:2] == ["Chat in alpha: remember this", "You edited what it knows across canvases"]


def test_commit_never_raises_and_needs_a_repository(tmp_path):
    plain = tmp_path / "not-a-repo"
    plain.mkdir()
    (plain / "memory.md").write_text("x")
    assert history.commit(str(plain), "Nope") is False and history.head(str(plain)) == ""
    assert history.changes(str(plain)) == [] and history.diff(str(plain), "deadbeef") is None
    assert history.commit(str(tmp_path / "missing"), "Nope") is False


def test_without_git_a_home_is_made_and_nothing_is_committed(monkeypatch):
    monkeypatch.setattr(history, "available", lambda: False)
    c = make_character()
    assert not os.path.exists(os.path.join(c.home, ".git")) and os.path.isfile(os.path.join(c.home, "memory.md"))
    r, _ = resident_in(c)
    assert history.commit(c.home, "x") is False and history.head(c.home) == "" and history.changes(c.home) == []
    assert history.merge_lines("a\n", "a\n", "a\nb\n") is None


def test_head_is_the_home_s_newest_commit(world):
    c, _, _ = world
    first = history.head(c.home)
    assert first == git(c.home, "rev-parse", "--short", "HEAD").strip() and len(first) >= 7
    _put(c.home, "memory.md", "- A fact.\n")
    history.commit(c.home, "Learned")
    assert history.head(c.home) != first


# ------------------------------------------------------------------ changes ---
def test_changes_is_the_log_of_what_touched_knowledge_by_kind(world):
    c, r, _ = world
    rel = os.path.relpath(r.home, c.home)
    _put(r.home, "memory.md", "- [1 · 2026-12-01] Join on osm_id.\n")
    history.commit(c.home, "Chat in alpha: remember the join key", [rel])
    _put(r.home, "memory.md", "- [2 · 2026-12-02] Join on osm_id.\n")
    history.commit(c.home, "Canvas memory: alpha\n\nThe user fixed **the join** on `osm_id`.\n\nA second paragraph.", [rel])
    _put(c.home, "memory.md", "- [1 · 2026-12-02] The user wants parquet.\n")
    _put(c.home, "skills/joining-layers/SKILL.md", hm.skill_text("joining-layers", "Joining", "Check the CRS."))
    history.commit(c.home, "Learned\n\nI now check the CRS before a join.")
    _put(c.home, "memory.md", "- [1 · 2026-12-02] The user wants parquet files.\n")
    history.commit(c.home, "You edited what it knows across canvases", ["memory.md"])
    got = history.changes(c.home)
    assert [(x["kind"], x["label"], x["canvas"], x["said"]) for x in got] == [
        ("edit", "You edited what it knows across canvases", "", ""),
        ("learned", "Learned", "", "I now check the CRS before a join."),
        ("canvas", "Canvas memory: alpha", "alpha", "The user fixed the join on osm_id."),  # first paragraph, plain
        ("chat", "Chat in alpha: remember the join key", "alpha", "")]
    assert all(len(x["sha"]) == 40 and x["at"] > 0 for x in got)
    assert [x["at"] for x in got] == sorted((x["at"] for x in got), reverse=True)
    assert len(history.changes(c.home, cap=2)) == 2 and history.changes(c.home, cap=2) == got[:2]


def test_bookkeeping_commits_are_not_in_the_feed(world):
    c, r, _ = world
    rel = os.path.relpath(r.home, c.home)
    store.update(c.id, model="opus")                                # "Settings"
    _put(r.home, "notes.txt", "a chat left a file, not a memory")
    history.commit(c.home, "Chat in alpha: write a file", [rel])    # a chat turn that changed no knowledge
    _put(r.home, "CLAUDE.md", "tampered")
    history.commit(c.home, "Settings", [rel])
    _put(c.home, "memory.md", "- Sneaked in under a bookkeeping name.\n")
    history.commit(c.home, "Settings", ["memory.md"])
    resident_in(c, "beta")                                          # "Moved into beta"
    assert history.changes(c.home) == []
    assert subjects(c.home) == ["Moved into beta", "Settings", "Settings", "Chat in alpha: write a file", "Settings",
                                "Moved into alpha", "Created"]


def test_a_learning_run_s_commit_is_listed_even_when_it_moved_only_lessons(world):
    c, _, _ = world
    _put(c.home, "lessons/20261201-010000-r1.md", "# Lessons from the canvas alpha\n\n- [user] x\n")
    history.commit(c.home, "Canvas memory: alpha\n\nNothing new about this canvas.", ["lessons"])
    assert [(x["kind"], x["canvas"], x["said"]) for x in history.changes(c.home)] == [
        ("canvas", "alpha", "Nothing new about this canvas.")]


def test_a_learning_run_of_any_kind_of_place_is_read_back(world):
    c, r, _ = world
    assert history.memory_subject("canvas", "alpha") == "Canvas memory: alpha"
    assert history.memory_subject("project", "site") == "Project memory: site"
    assert history.memory_subject(None, "x") == "Place memory: x"
    _put(r.home, "memory.md", "- x\n")
    history.commit(c.home, history.memory_subject("project", "site: v2") + "\n\nIt said so.", [os.path.relpath(r.home, c.home)])
    got = history.changes(c.home)[0]
    assert (got["kind"], got["label"], got["canvas"], got["said"]) == ("canvas", "Project memory: site: v2", "site: v2", "It said so.")
    # A subject that only looks alike is not a learning run.
    assert history._kind("memory: x") == history._kind("Canvas Memory: x") == history._kind("My canvas memory: x") == "settings"


def test_a_canvas_named_with_a_colon_is_read_back_whole(world):
    c, r, _ = world
    _put(r.home, "memory.md", "- x\n")
    history.commit(c.home, "Chat in alpha: why: because", [os.path.relpath(r.home, c.home)])
    assert history.changes(c.home)[0]["canvas"] == "alpha"


# --------------------------------------------------------------------- diff ---
def test_diff_shows_one_change_over_the_knowledge_files(world):
    c, r, _ = world
    rel = os.path.relpath(r.home, c.home)
    _put(c.home, "memory.md", "- [1 · 2026-12-01] The user wants parquet.\n")
    history.commit(c.home, "You edited what it knows across canvases", ["memory.md"])
    _put(c.home, "memory.md", "- [2 · 2026-12-02] The user wants parquet.\n- [1 · 2026-12-02] Join on osm_id.\n")
    _put(c.home, "skills/joining-layers/SKILL.md", hm.skill_text("joining-layers", "Joining", "Check the CRS."))
    _put(c.home, "skills.json", '{"joining-layers": {"origin": "learned"}}\n')
    _put(c.home, "lessons-archive/20261201-010000-r1.md", "- [user] x\n")
    _put(r.home, "memory.md", "- [1 · 2026-12-02] A canvas fact.\n")
    _put(r.home, "CLAUDE.md", "not knowledge")
    history.commit(c.home, "Learned\n\nI learned **two** things.\n\nAnd more.")
    sha = history.changes(c.home)[0]["sha"]
    got = history.diff(c.home, sha)
    assert (got["sha"], got["kind"], got["label"], got["canvas"]) == (sha, "learned", "Learned", "")
    assert got["said"] == "I learned **two** things.\n\nAnd more." and got["at"] > 0  # whole, as it was written
    assert got["diff"].splitlines() == [
        "### memory.md", "@@ -1 +1,2 @@",
        "-- [1 · 2026-12-01] The user wants parquet.",
        "+- [2 · 2026-12-02] The user wants parquet.", "+- [1 · 2026-12-02] Join on osm_id.",
        f"### {rel}/memory.md", "@@ -0,0 +1 @@", "+- [1 · 2026-12-02] A canvas fact.",
        "### skills/joining-layers/SKILL.md", "@@ -0,0 +1,6 @@", "+---", "+name: joining-layers",
        '+description: "Joining"', "+---", "+", "+Check the CRS."]
    assert history.diff(c.home, sha[:7])["sha"] == sha  # a short id names the same commit


def test_diff_refuses_what_is_not_a_commit_of_the_home(world):
    c, _, _ = world
    for bad in ("", None, "HEAD", "master", "deadbeef", "0" * 40, "-p", "abc", "g" * 8, "HEAD~1", "1234567; rm -rf /",
                "--output=/tmp/x"):
        assert history.diff(c.home, bad) is None, bad


# -------------------------------------------------------------- merge_lines ---
def test_merge_lines_keeps_both_sides_lines():
    base = "- [1 · 2026-12-01] one\n- [1 · 2026-12-01] two\n"
    current = base + "- [1 · 2026-12-02] the user added this meanwhile\n"
    new = "- [2 · 2026-12-02] one\n- [1 · 2026-12-01] two\n- [1 · 2026-12-02] the run learned this\n"
    got = history.merge_lines(current, base, new)
    assert sorted(got.splitlines()) == sorted([
        "- [2 · 2026-12-02] one", "- [1 · 2026-12-01] two", "- [1 · 2026-12-02] the user added this meanwhile",
        "- [1 · 2026-12-02] the run learned this"])
    assert "<<<<<<<" not in got and "=======" not in got  # a union, never conflict markers
    assert history.merge_lines(base, base, new) == new and history.merge_lines(current, base, base) == current


# --------------------------------------------------------------- turn_ended ---
def test_a_turn_of_a_resident_s_chat_is_noted_and_committed(world):
    c, r, _ = world
    write_transcript(r.home, "chat-1", [user("Remember that I want   parquet here"), said("Noted in my memory.")])
    _put(r.home, "memory.md", "- [1 · 2026-12-14] The user wants parquet here.\n")
    assert history.turn_ended(r.home, "chat-1") is True  # the agent commits nothing of its own
    rec = store.res_state(r)["sources"]["chat-1"]
    assert (rec["kind"], rec["waiting"], rec["line"], rec["title"]) == ("chat", True, 0, "Remember that I want parquet here")
    assert subjects(c.home)[0] == "Chat in alpha: Remember that I want parquet here" and dirty(c.home) == []
    (change,) = history.changes(c.home)
    assert (change["kind"], change["canvas"]) == ("chat", "alpha")
    # The next turn: named by the newest thing the user typed; nothing changed in the home, so no commit.
    write_transcript(r.home, "chat-1", [user("What is in this canvas?"), said("Three nodes.")], mode="a")
    assert history.turn_ended(os.path.join(r.home, "inbox"), "chat-1") is True
    assert len(history.changes(c.home)) == 1 and len(store.res_state(r)["sources"]) == 1


def test_a_task_s_turn_in_a_canvas_is_noted_for_that_canvas_and_left_to_the_agent(world):
    c, r, clone = world
    beta = make_clone("beta")
    write_transcript(clone, "task-a", [user("Fix the join"), said("Done.")])
    write_transcript(beta, "task-b", [user("Add a legend"), said("Done.")])
    before = subjects(c.home)
    assert history.turn_ended(os.path.join(clone, "roads.py"), "task-a") is False  # the task's own commit goes ahead
    assert history.turn_ended(beta, "task-b") is False
    rec = store.res_state(r)["sources"]["task-a"]
    assert (rec["kind"], rec["waiting"], rec["title"]) == ("task", True, "Fix the join")
    (other,) = [x for x in store.residents(c) if x.id != r.id]  # the first task on beta made its resident
    assert other.place["name"] == "beta" and list(store.res_state(other)["sources"]) == ["task-b"]
    assert list(store.res_state(r)["sources"]) == ["task-a"]
    assert subjects(c.home) == ["Moved into beta"] + before  # noting is the app's state, never a commit
    assert sources.count(r) == 1 and sources.count(other) == 1


def test_a_learning_run_s_turn_marks_the_run_finished_for_its_cycle(world):
    c, r, _ = world
    digest, distill = paths.digest_dir(r.id), paths.distill_dir(c.id)
    store.change_res_state(r, lambda d: d.update(run={"session": "learn-1", "dir": digest, "started": 1.0}))
    store.change_state(c, lambda d: d.update(run={"session": "learn-2", "dir": distill, "started": 1.0}))
    assert history.turn_ended(digest, "someone-else") is True and history.turn_ended(distill, "someone-else") is True
    assert "done" not in store.res_state(r)["run"] and "done" not in store.state(c)["run"]
    assert history.turn_ended(digest, "learn-1") is True
    assert store.res_state(r)["run"]["done"] is True and "done" not in store.state(c)["run"]
    assert history.turn_ended(os.path.join(distill, "skills"), "learn-2") is True
    assert store.state(c)["run"]["done"] is True
    assert store.res_state(r)["sources"] == {}  # a run is never something to learn from
    # A run of a resident or character that is gone, or one with no run recorded: still theirs, nothing happens.
    assert history.turn_ended(paths.digest_dir("nope"), "x") is True
    store.change_res_state(r, lambda d: d.update(run=None))
    assert history.turn_ended(digest, "learn-1") is True and store.res_state(r)["run"] is None


def test_any_other_turn_inside_the_root_is_theirs_and_does_nothing(world):
    c, r, _ = world
    before = subjects(c.home)
    for target in (c.home, os.path.join(c.home, "skills"), paths.state_root(), paths.plugin_dir(c.id),
                   os.path.join(c.home, "residents", "gone-123"), paths.root()):
        assert history.turn_ended(target, "sess-1") is True, target
    assert subjects(c.home) == before and store.res_state(r)["sources"] == {}


def test_a_turn_anywhere_else_is_not_a_character_s(world, tmp_path):
    c, r, _ = world
    reference = make_clone("mirrored", marker="col-1", sync="mirror")
    for target in (str(tmp_path / "proj"), str(tmp_path / "ws" / "experts" / "canvas"), reference):
        assert history.turn_ended(target, "sess-1") is False, target
    assert history.turn_ended("", "sess-1") is False and history.turn_ended(r.home, "") is False
    assert [x.id for x in store.residents(c)] == [r.id]


def test_a_task_s_turn_is_not_noted_while_the_bot_is_switched_off(world):
    c, r, clone = world
    beta = make_clone("beta")
    write_transcript(beta, "task-b", [user("Add a legend")])
    store.update(c.id, enabled=False)
    assert history.turn_ended(beta, "task-b") is False
    assert [x.id for x in store.residents(c)] == [r.id]  # nobody moved into beta
    # Its own chat's turn still commits in its home: that folder is the bot's whether it is on or not.
    write_transcript(r.home, "chat-1", [user("Hello")])
    assert history.turn_ended(r.home, "chat-1") is True


def test_a_task_s_turn_is_not_noted_while_canvases_is_off(world, monkeypatch):
    """Switched off after the bot moved in: a task's turn on its canvas is no longer its business."""
    from fused_render.shell import prefs

    c, r, clone = world
    beta = make_clone("beta")
    write_transcript(clone, "task-a", [user("Fix the join")])
    write_transcript(beta, "task-b", [user("Add a legend")])
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: False)
    assert history.turn_ended(clone, "task-a") is False and history.turn_ended(beta, "task-b") is False
    assert store.res_state(r)["sources"] == {} and [x.id for x in store.residents(c)] == [r.id]
    # Its own folders stay its own: a turn there is still not the agent's to commit.
    write_transcript(r.home, "chat-1", [user("Hello")])
    assert history.turn_ended(r.home, "chat-1") is True and history.turn_ended(paths.root(), "x") is True
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)
    assert history.turn_ended(clone, "task-a") is False
    assert list(store.res_state(r)["sources"]) == ["chat-1", "task-a"]


def test_a_task_s_turn_without_a_transcript_notes_nothing(world):
    c, r, clone = world
    assert history.turn_ended(clone, "no-transcript") is False
    assert store.res_state(r)["sources"] == {}


def test_ended_ignores_a_kind_it_does_not_know(world):
    c, r, _ = world
    learn.ended("plugin", c.id, "x")
    learn.ended("digest", "", "x")
    learn.ended("distill", "nope", "x")
    assert store.state(c).get("run") is None
