"""Learning (`characters/learn.py`, `scheduler.py`): when a cycle is due, what a run may land, and whole cycles
with the session itself replaced: `learn._spawn` is a fake that edits the run's folder the way a session would
and ends its turn the way `agent._poll` reports one, so no `claude` ever runs."""
from _characters_conftest import *  # noqa: F401,F403
from _characters_conftest import needs_git
import os
import threading
import time

import pytest

from fused_render import claude_spawn
from fused_render.characters import history, learn, paths, plugin, scheduler, sources, store, transcripts
from fused_render.characters import home as hm
from fused_render.claude_agent import agent_module

H = 3600
FACT = "- [1 · 2026-12-01] The roads join on osm_id.\n"


def _at(hour):
    """A moment of today at `hour` o'clock here (the night window is local time)."""
    return time.mktime((2026, 12, 14, hour, 30, 0, 0, 0, -1))


def _put(folder, rel, text):
    hm.write_text(os.path.join(folder, rel), text)


def _read(folder, rel):
    return hm.read_text(os.path.join(folder, rel), None)


def _tree(root):
    out = []
    for folder, _, files in os.walk(root):
        out += [os.path.relpath(os.path.join(folder, f), root) for f in files]
    return sorted(out)


@pytest.fixture
def c():
    return make_character()


# ---------------------------------------------------------------------- due ---
def _waiting_bot(c, last_cycle):
    r, _ = resident_in(c)
    sources.add_note(r, "Note", "Something to learn from.")
    store.change_state(c, lambda d: d.update(last_cycle=last_cycle))
    return r


@pytest.mark.parametrize("hour, gap_h, due", [
    (3, 21, True),      # night, and the last cycle was long enough ago
    (1, 20, True),      # the window opens at 01:00, the gap at 20 hours
    (5, 21, True),
    (3, 19, False),     # night, but it learned this evening
    (0, 21, False),     # not night yet
    (6, 21, False),     # the window closed at 06:00
    (12, 21, False),    # daytime: it waits for the night …
    (12, 35, False),
    (12, 36, True),     # … unless the machine slept through one
    (23, 48, True),
    (3, 0, False),
])
def test_a_cycle_is_due_at_night_or_once_overdue(c, hour, gap_h, due):
    now = _at(hour)
    _waiting_bot(c, now - gap_h * H)
    assert learn.due(c, now) is due


def test_a_new_bot_s_first_cycle_is_overdue_by_definition_once_something_waits(c):
    r, _ = resident_in(c)
    assert learn.due(c, _at(12)) is False and learn.due(c, _at(3)) is False  # nothing waits
    assert learn.waiting(c) == 0
    sources.add_note(r, "Note", "x")
    assert learn.waiting(c) == 1 and learn.due(c, _at(12)) is True  # last_cycle 0: longer ago than any gap


def test_what_waits_is_conversations_notes_and_lessons(c):
    r, clone = resident_in(c)
    now = _at(3)
    store.change_state(c, lambda d: d.update(last_cycle=now - 21 * H))
    assert learn.due(c, now) is False
    write_transcript(clone, "task-1", [user("Fix the join")])  # found on disk: nobody has to note it
    sources.discover(r, force=True)
    assert learn.waiting(c) == 1 and learn.due(c, now) is True
    store.change_res_state(r, lambda d: d["sources"]["task-1"].update(waiting=False))
    assert learn.due(c, now) is False
    _put(c.home, "lessons/20261201-010000-r1.md", "# Lessons from the canvas alpha\n\n- [user] x\n")
    assert learn.waiting(c) == 1 and learn.due(c, now) is True  # a lesson alone is work for the cross-canvas run


def test_a_switched_off_or_busy_bot_is_never_due(c):
    now = _at(3)
    _waiting_bot(c, now - 40 * H)
    assert learn.due(c, now) is True
    learn._RUNNING[c.id] = threading.Event()
    assert learn.due(c, now) is False
    learn._RUNNING.clear()
    off = store.update(c.id, enabled=False)
    assert learn.due(off, now) is False and learn.due(store.update(c.id, enabled=True), now) is True


# ------------------------------------------------------------- lesson_lines ---
def test_lesson_lines_keeps_the_well_formed_candidates():
    text = ("# Lessons\n\n- [user] Always save tables as parquet.\n  - [here] Use EPSG:4326 in this one.\n"
            "- [worked] Checking the CRS before a join avoided an empty result.\n- [failed] `fused run` without a "
            "bbox timed out.\n- [ user ] Spaces inside the tag are fine.\n"
            "- [guess] Not an evidence the app knows.\n- [user]\n- [user]   \n- no tag at all\n* [user] A star is not "
            "the format.\n[user] Nor is a bare line.\n- [USER] Nor capitals.\n- user] broken\nnone\n")
    assert learn.lesson_lines(text) == [
        "- [user] Always save tables as parquet.", "- [here] Use EPSG:4326 in this one.",
        "- [worked] Checking the CRS before a join avoided an empty result.",
        "- [failed] `fused run` without a bbox timed out.", "- [ user ] Spaces inside the tag are fine."]
    assert learn.EVIDENCE == ("user", "here", "worked", "failed")
    assert learn.lesson_lines("none\n") == [] and learn.lesson_lines("") == [] and learn.lesson_lines(None) == []


def test_lesson_lines_are_capped_in_number_and_length():
    got = learn.lesson_lines("\n".join(f"- [user] lesson {i} " + "x" * 900 for i in range(50)))
    assert len(got) == 20 and all(len(ln) == 600 for ln in got)
    assert [ln.split()[3] for ln in got] == [str(i) for i in range(20)]  # the first ones, in order


# ------------------------------------------------------------ memory landing ---
def _facts(n, start=0):
    return "".join(f"- [1 · 2026-12-01] fact {i}\n" for i in range(start, start + n))


def test_a_rewrite_that_wipes_a_sizeable_memory_is_not_accepted():
    assert learn._accept_memory(_facts(10), _facts(4)) is True          # keeps 40 %: a hard prune, still a rewrite
    assert learn._accept_memory(_facts(10), _facts(3)) is False         # a run that lost its way
    assert learn._accept_memory(_facts(10), "") is False
    assert learn._accept_memory(_facts(10), "I have cleaned everything up.\n") is False  # prose is not facts
    assert learn._accept_memory(_facts(9), "") is True                  # a small memory may be emptied
    assert learn._accept_memory("", _facts(3)) is True
    assert learn._accept_memory(_facts(30), _facts(12)) is True and learn._accept_memory(_facts(30), _facts(11)) is False


def test_an_oversized_rewrite_is_not_accepted():
    assert learn._accept_memory("", "- " + "x" * learn.MEMORY_CAP) is False
    assert learn._accept_memory("", "- " + "x" * (learn.MEMORY_CAP - 2)) is True
    assert learn._accept_memory("", "- " + "é" * (learn.MEMORY_CAP // 2)) is False  # bytes, not characters


def test_merge_writes_a_run_s_rewrite_when_nobody_else_wrote(tmp_path):
    path = str(tmp_path / "memory.md")
    _put(str(tmp_path), "memory.md", FACT)
    assert learn._merge(path, FACT, FACT) is False                       # the run changed nothing
    assert learn._merge(path, FACT, "  " + FACT + "\n") is False         # … but whitespace
    assert learn._merge(path, FACT, FACT + "- [1 · 2026-12-14] New.") is True
    assert open(path).read() == FACT + "- [1 · 2026-12-14] New.\n"        # ends with a newline, for the next append
    assert learn._merge(path, FACT, FACT + "- [1 · 2026-12-14] New.\n") is False  # already what the file holds
    assert learn._merge(str(tmp_path / "missing.md"), "", "- A first fact.\n") is True
    assert open(tmp_path / "missing.md").read() == "- A first fact.\n"


@needs_git
def test_merge_keeps_what_was_written_while_the_run_read(tmp_path):
    path = str(tmp_path / "memory.md")
    base = _facts(3)
    current = base + "- [1 · 2026-12-14] The user said this in the chat meanwhile.\n"
    _put(str(tmp_path), "memory.md", current)
    new = base.replace("[1 · 2026-12-01] fact 0", "[2 · 2026-12-14] fact 0") + "- [1 · 2026-12-14] The run learned this.\n"
    assert learn._merge(path, base, new) is True
    got = open(path).read()
    assert sorted(got.splitlines()) == sorted([
        "- [2 · 2026-12-14] fact 0", "- [1 · 2026-12-01] fact 1", "- [1 · 2026-12-01] fact 2",
        "- [1 · 2026-12-14] The user said this in the chat meanwhile.", "- [1 · 2026-12-14] The run learned this."])
    assert "<<<<" not in got and got.endswith("\n")


@needs_git
def test_merge_does_not_double_a_line_both_sides_wrote_when_the_rewrite_lacks_its_final_newline(tmp_path):
    """One fact per line, "never a second line" (`home.MEMORY_RULES`): the chat wrote a line while the run read,
    the run wrote the same line, and the run's file does not end with a newline (an Edit that appended one line)."""
    path = str(tmp_path / "memory.md")
    line = "- [1 · 2026-12-14] The user wants parquet."
    _put(str(tmp_path), "memory.md", FACT + line + "\n")
    learn._merge(path, FACT, FACT + line)
    assert open(path).read() == FACT + line + "\n"


def test_merge_refuses_a_wipe_and_leaves_the_file_alone(tmp_path):
    path = str(tmp_path / "memory.md")
    base = _facts(12)
    _put(str(tmp_path), "memory.md", base)
    assert learn._merge(path, base, "- [1 · 2026-12-14] Everything else was noise.\n") is False
    assert learn._merge(path, base, "") is False
    assert open(path).read() == base
    edited = base + "- [1 · 2026-12-14] Written meanwhile.\n"
    _put(str(tmp_path), "memory.md", edited)
    assert learn._merge(path, base, "") is False and open(path).read() == edited


# -------------------------------------------------------------- _land_digest ---
@pytest.fixture
def landed(c):
    """A resident with a memory, one noted conversation and one note, and a canvas run's folder ready to land."""
    r, clone = resident_in(c)
    _put(r.home, "memory.md", FACT)
    history.commit(c.home, "Chat in alpha: remember the join", [os.path.relpath(r.home, c.home)])
    p = write_transcript(clone, "task-1", [user("Fix the join"), said("Done.")])
    sources.note(r, "task-1", clone, "task")
    note = sources.add_note(r, 'Note from task "Fix the join"', "Always join on osm_id.")
    folder = paths.digest_dir(r.id)
    _put(folder, "memory.md", FACT + "- [1 · 2026-12-14] The legend goes bottom-left.\n")
    _put(folder, "lessons.md", "- [user] Always save tables as parquet.\n- [guess] Not kept.\n- [worked] Check the CRS.\n")
    return c, r, clone, folder, p, note


def test_a_canvas_run_lands_memory_lessons_notes_and_watermarks(landed):
    c, r, clone, folder, p, note = landed
    before = time.time()
    learn._land_digest(c, r, folder, FACT, {"task-1": 2}, [note], "The user fixed the join.\n\nI remember the legend.")
    assert _read(r.home, "memory.md") == FACT + "- [1 · 2026-12-14] The legend goes bottom-left.\n"
    (lesson,) = sources.lessons(c)
    assert lesson["file"].endswith(f"-{r.id}.md") and lesson["canvas"] == "alpha"
    assert lesson["text"] == "- [user] Always save tables as parquet.\n- [worked] Check the CRS."
    assert _read(c.home, "lessons/" + lesson["file"]).startswith(
        f"# Lessons from the canvas alpha ({time.strftime('%Y-%m-%d')})\n\n- [user] Always")
    assert os.listdir(os.path.join(r.home, "inbox")) == [] and os.listdir(os.path.join(r.home, "inbox-archive")) == [note]
    st = store.res_state(r)
    assert st["sources"]["task-1"]["line"] == 2 and st["sources"]["task-1"]["waiting"] is False
    assert st["sources"]["task-1"]["path"] == p and st["last_digest"] >= before
    assert sources.count(r) == 0 and sources.waiting(r) == []
    assert _read(c.home, "memory.md") == ""  # a canvas's run never writes what holds everywhere


@needs_git
def test_a_canvas_run_is_one_commit_with_its_reply_as_the_body(landed):
    c, r, _, folder, _, note = landed
    learn._land_digest(c, r, folder, FACT, {"task-1": 2}, [note], "The user fixed the join.\n\nI remember the legend.")
    assert subjects(c.home)[0] == "Canvas memory: alpha" and dirty(c.home) == []
    change = history.changes(c.home)[0]
    assert (change["kind"], change["canvas"], change["said"]) == ("canvas", "alpha", "The user fixed the join.")
    got = history.diff(c.home, change["sha"])
    assert got["said"] == "The user fixed the join.\n\nI remember the legend."
    assert got["diff"].splitlines()[-1] == "+- [1 · 2026-12-14] The legend goes bottom-left."
    assert git(c.home, "show", "--name-only", "--format=", "HEAD").split() == sorted(
        [f"lessons/{sources.lessons(c)[0]['file']}", f"{os.path.relpath(r.home, c.home)}/inbox-archive/{note}",
         f"{os.path.relpath(r.home, c.home)}/memory.md"])


@needs_git
def test_what_the_chat_wrote_before_the_run_landed_stays_its_own_change(landed):
    c, r, _, folder, _, note = landed
    chat_line = "- [1 · 2026-12-14] The user wants the basemap dark.\n"
    _put(r.home, "memory.md", FACT + chat_line)  # the chat's edit, its turn end not polled yet
    learn._land_digest(c, r, folder, FACT, {"task-1": 2}, [note], "")
    assert subjects(c.home)[:2] == ["Canvas memory: alpha", "Chat in alpha: memory"]
    assert [x["kind"] for x in history.changes(c.home)[:2]] == ["canvas", "chat"]
    text = _read(r.home, "memory.md")
    assert chat_line in text and "- [1 · 2026-12-14] The legend goes bottom-left.\n" in text and FACT in text
    assert git(c.home, "log", "-1", "--format=%b").strip() == ""  # no reply: a subject alone


def test_a_conversation_that_went_on_during_the_run_waits_again(landed):
    c, r, clone, folder, _, note = landed
    write_transcript(clone, "task-1", [user("And the legend?"), said("Done too.")], mode="a")
    learn._land_digest(c, r, folder, FACT, {"task-1": 2}, [note], "")
    rec = store.res_state(r)["sources"]["task-1"]
    assert (rec["line"], rec["waiting"]) == (2, True)  # learned up to the line it read; the rest is new
    assert [cv["sid"] for cv in sources.conversations(r)] == ["task-1"]


def test_a_canvas_run_with_nothing_for_other_canvases_sends_no_lessons(landed):
    c, r, _, folder, _, note = landed
    for text in ("none\n", "", "Nothing here generalises.\n", "- [maybe] x\n"):
        _put(folder, "lessons.md", text)
        learn._land_digest(c, r, folder, FACT, {}, [], "")
    os.remove(os.path.join(folder, "lessons.md"))
    learn._land_digest(c, r, folder, FACT, {}, [], "")
    assert sources.lessons(c) == [] and os.listdir(os.path.join(c.home, "lessons")) == []
    assert sources.notes(r)[0]["name"] == note  # a note the run was not given stays in the inbox


def test_a_canvas_run_that_wiped_the_memory_lands_everything_but_that(landed):
    c, r, _, folder, _, note = landed
    base = _facts(12)
    _put(r.home, "memory.md", base)
    _put(folder, "memory.md", "")
    learn._land_digest(c, r, folder, base, {"task-1": 2}, [note], "")
    assert _read(r.home, "memory.md") == base and len(sources.lessons(c)) == 1
    assert store.res_state(r)["sources"]["task-1"]["waiting"] is False


def test_a_run_that_deleted_its_memory_file_changes_no_memory(landed):
    c, r, _, folder, _, note = landed
    os.remove(os.path.join(folder, "memory.md"))
    learn._land_digest(c, r, folder, FACT, {"task-1": 2}, [note], "")
    assert _read(r.home, "memory.md") == FACT


# ------------------------------------------------------------- _land_distill ---
def _skill(folder, name, desc, body):
    _put(folder, f"skills/{name}/SKILL.md", hm.skill_text(name, desc, body))


@pytest.fixture
def distilled(c):
    """A character with a memory, a shipped, a user's and a learned skill, two lesson files, and a cross-canvas
    run's folder holding copies of them, as `_distill` prepares it."""
    _put(c.home, "memory.md", FACT)
    plugin.save(c, "shipped-one", "Shipped", "Shipped steps.", new=True, origin="shipped")
    plugin.save(c, "user-one", "The user's", "The user's steps.", new=True)
    plugin.save(c, "learned-one", "Learned earlier", "Earlier steps.", new=True, origin="learned")
    for name, canvas in (("20261213-010000-r1.md", "alpha"), ("20261213-010001-r2.md", "beta")):
        _put(c.home, f"lessons/{name}", f"# Lessons from the canvas {canvas} (2026-12-13)\n\n- [worked] Check the CRS.\n")
    history.commit(c.home, "Settings")
    snap = {s["name"]: {"text": hm.skill_text(s["name"], s["description"], s["body"]), "origin": s["origin"]}
            for s in plugin.skills(c)}
    folder = paths.distill_dir(c.id)
    _put(folder, "memory.md", FACT)
    for name, s in snap.items():
        _put(folder, f"skills/{name}/SKILL.md", s["text"])
    return c, folder, snap, ["20261213-010000-r1.md", "20261213-010001-r2.md"]


def _by_name(c):
    return {s["name"]: s for s in plugin.skills(c)}


def test_the_cross_canvas_run_lands_memory_and_a_learned_skill(distilled):
    c, folder, snap, lessons = distilled
    _put(folder, "memory.md", FACT + "- [1 · 2026-12-14] The user wants parquet everywhere.\n")
    _skill(folder, "checking-the-crs", "Checking the CRS. Use when joining two layers.", "1. Read both CRS.\n2. Reproject.")
    before = time.time()
    learn._land_distill(c, folder, FACT, snap, lessons, "I now check the CRS before every join.")
    assert _read(c.home, "memory.md") == FACT + "- [1 · 2026-12-14] The user wants parquet everywhere.\n"
    new = _by_name(c)["checking-the-crs"]
    assert (new["origin"], new["off"]) == ("learned", False) and new["learned_at"] >= before
    assert (new["description"], new["body"]) == ("Checking the CRS. Use when joining two layers.",
                                                 "1. Read both CRS.\n2. Reproject.")
    assert sorted(_by_name(c)) == ["checking-the-crs", "learned-one", "shipped-one", "user-one"]
    # The lessons it read are kept beside the next ones, not read again as new.
    assert sources.lessons(c) == [] and sorted(os.listdir(os.path.join(c.home, "lessons-archive"))) == lessons
    assert "checking-the-crs" in os.listdir(os.path.join(plugin.build(c), "skills"))  # and it reaches a session


@needs_git
def test_the_cross_canvas_run_is_the_learned_commit(distilled):
    c, folder, snap, lessons = distilled
    _put(folder, "memory.md", FACT + "- [1 · 2026-12-14] The user wants parquet everywhere.\n")
    _skill(folder, "checking-the-crs", "Checking the CRS", "Read both CRS.")
    learn._land_distill(c, folder, FACT, snap, lessons, "I now check the CRS before every join.")
    assert subjects(c.home)[0] == "Learned" and dirty(c.home) == []
    change = history.changes(c.home)[0]
    assert (change["kind"], change["label"], change["said"]) == ("learned", "Learned", "I now check the CRS before every join.")
    shown = history.diff(c.home, change["sha"])["diff"]
    assert "### memory.md" in shown and "### skills/checking-the-crs/SKILL.md" in shown
    assert "skills.json" not in shown and "lessons" not in shown


def test_a_shipped_skill_is_never_overwritten_by_a_run(distilled):
    c, folder, snap, lessons = distilled
    _skill(folder, "shipped-one", "Shipped, improved by the run", "The run's own steps.")
    learn._land_distill(c, folder, FACT, snap, lessons, "")
    got = _by_name(c)["shipped-one"]
    assert (got["description"], got["body"], got["origin"]) == ("Shipped", "Shipped steps.", "shipped")


def test_a_run_may_improve_a_skill_nobody_changed_meanwhile(distilled):
    c, folder, snap, lessons = distilled
    _skill(folder, "user-one", "The user's, sharpened", "Better steps.")
    _skill(folder, "learned-one", "Learned earlier, sharpened", "Better earlier steps.")
    plugin.save(c, "learned-one", None, "The user rewrote this while the run was reading.")  # changed meanwhile
    learn._land_distill(c, folder, FACT, snap, lessons, "")
    by = _by_name(c)
    assert (by["user-one"]["description"], by["user-one"]["body"], by["user-one"]["origin"]) == (
        "The user's, sharpened", "Better steps.", "user")
    assert by["learned-one"]["body"] == "The user rewrote this while the run was reading."  # the user's edit wins
    assert by["learned-one"]["origin"] == "learned"


def test_a_run_removes_only_a_skill_it_learned_itself(distilled):
    import shutil

    c, folder, snap, lessons = distilled
    for name in ("shipped-one", "user-one", "learned-one"):
        shutil.rmtree(os.path.join(folder, "skills", name))  # the run merged them all away
    learn._land_distill(c, folder, FACT, snap, lessons, "")
    assert sorted(_by_name(c)) == ["shipped-one", "user-one"]


def test_a_learned_skill_the_user_edited_is_not_removed(distilled):
    import shutil

    c, folder, snap, lessons = distilled
    shutil.rmtree(os.path.join(folder, "skills", "learned-one"))
    plugin.save(c, "learned-one", None, "Edited by the user meanwhile.")
    learn._land_distill(c, folder, FACT, snap, lessons, "")
    assert _by_name(c)["learned-one"]["body"] == "Edited by the user meanwhile."


def test_what_is_not_a_well_formed_skill_does_not_land(distilled, tmp_path):
    c, folder, snap, lessons = distilled
    _skill(folder, "Bad_Name", "A bad folder name", "Steps.")
    _put(folder, "skills/no-frontmatter/SKILL.md", "Just some steps, no description.\n")
    _put(folder, "skills/no-body/SKILL.md", '---\nname: no-body\ndescription: "Only a description"\n---\n')
    _put(folder, "skills/no-skill-md/notes.txt", "x")
    _put(folder, "skills/loose-file.md", "not a folder")
    _put(folder, "skills/too-long/SKILL.md", hm.skill_text("too-long", "d" * (hm.SKILL_DESC_CAP + 1), "Steps."))
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "SKILL.md").write_text(hm.skill_text("linked", "From outside the run's folder", "Steps."))
    os.symlink(outside, os.path.join(folder, "skills", "linked"))
    os.makedirs(os.path.join(folder, "skills", "linked-file"))
    os.symlink(outside / "SKILL.md", os.path.join(folder, "skills", "linked-file", "SKILL.md"))
    _skill(folder, "good-one", "A good one", "Steps.")
    learn._land_distill(c, folder, FACT, snap, lessons, "")
    assert sorted(_by_name(c)) == ["good-one", "learned-one", "shipped-one", "user-one"]
    assert sorted(os.listdir(os.path.join(c.home, "skills"))) == ["good-one", "learned-one", "shipped-one", "user-one"]


def test_a_run_cannot_take_the_bot_past_its_skill_limit(distilled, monkeypatch):
    c, folder, snap, lessons = distilled
    monkeypatch.setattr(plugin, "SKILLS_MAX", 4)
    for name in ("new-a", "new-b", "new-c"):
        _skill(folder, name, f"About {name}", "Steps.")
    learn._land_distill(c, folder, FACT, snap, lessons, "")  # never raises: the rest of the run still lands
    assert sorted(_by_name(c)) == ["learned-one", "new-a", "shipped-one", "user-one"]
    assert sources.lessons(c) == []


def test_a_skill_the_user_added_under_the_same_name_meanwhile_is_kept(distilled):
    c, folder, snap, lessons = distilled
    _skill(folder, "checking-the-crs", "The run's", "The run's steps.")
    plugin.save(c, "checking-the-crs", "The user's", "The user's steps.", new=True)
    learn._land_distill(c, folder, FACT, snap, lessons, "")
    got = _by_name(c)["checking-the-crs"]
    assert (got["description"], got["origin"]) == ("The user's", "user")


def test_the_cross_canvas_run_does_not_wipe_a_sizeable_memory(distilled):
    c, folder, snap, lessons = distilled
    base = _facts(15)
    _put(c.home, "memory.md", base)
    _put(folder, "memory.md", "- [1 · 2026-12-14] Only this matters.\n")
    learn._land_distill(c, folder, base, snap, lessons, "")
    assert _read(c.home, "memory.md") == base


# ------------------------------------------------------------------ _earlier ---
def test_earlier_candidates_stay_beside_the_new_ones_for_a_while(c, monkeypatch):
    archive = os.path.join(c.home, "lessons-archive")
    now = time.time()
    for name, age in (("20261001-010000-r1.md", learn.EARLIER_S + H), ("20261201-010000-r1.md", 13 * 86400),
                      ("20261210-010000-r2.md", 4 * 86400), ("20261213-010000-r3.md", 86400)):
        _put(archive, name, f"# Lessons from the canvas {name[-5:-3]} (x)\n\n- [worked] From {name}.\n")
        os.utime(os.path.join(archive, name), (now - age, now - age))
    got = learn._earlier(c)
    assert [(x["file"], x["canvas"], x["text"]) for x in got] == [
        ("20261201-010000-r1.md", "r1", "- [worked] From 20261201-010000-r1.md."),
        ("20261210-010000-r2.md", "r2", "- [worked] From 20261210-010000-r2.md."),
        ("20261213-010000-r3.md", "r3", "- [worked] From 20261213-010000-r3.md.")]
    assert sorted(os.listdir(archive)) == [x["file"] for x in got]  # the one past the window was removed
    monkeypatch.setattr(learn, "EARLIER_MAX", 2)
    assert [x["file"] for x in learn._earlier(c)] == ["20261210-010000-r2.md", "20261213-010000-r3.md"]
    assert len(os.listdir(archive)) == 3  # over the count is left out of the run, not deleted
    assert learn._earlier(make_character(key="other", name="Other")) == []


# ----------------------------------------------------------------- whole cycles ---
class Runs:
    """`learn._spawn`'s stand-in. Each call records what the run was given, lets `digest` / `distill` edit the
    folder as a session would, and (unless they answer None: a run that failed) ends the turn the way a polled
    clean turn does: `history.turn_ended(folder, session)`."""

    def __init__(self):
        self.calls = []
        self.digest = lambda call: "I learned about this canvas."
        self.distill = lambda call: "I learned across the canvases."

    def __call__(self, c, folder, prompt, key, record, stop_ev):
        sid = f"learn-{len(self.calls) + 1}"
        record(sid)
        kind = key.rpartition(":")[2]
        call = {"kind": kind, "key": key, "folder": folder, "prompt": prompt, "sid": sid, "stop": stop_ev,
                "model": c.model, "files": {rel: _read(folder, rel) for rel in _tree(folder)},
                "learning": learn.learning(c), "busy": c.id in learn._RUNNING}
        self.calls.append(call)
        said = (self.digest if kind == "digest" else self.distill)(call)
        if said is None:
            return ""
        assert history.turn_ended(folder, sid) is True
        return said

    def kinds(self):
        return [x["kind"] for x in self.calls]


@pytest.fixture
def runs(monkeypatch):
    fake = Runs()
    monkeypatch.setattr(learn, "_spawn", fake)
    return fake


@pytest.fixture
def cycle(monkeypatch):
    """`cycle(c, only="")`: `learn.start`, then wait for the cycle's thread to have finished (its state written
    and its busy flag dropped), and answer what `start` answered."""
    real, real_start = learn._cycle, learn.start
    finished, threads = threading.Event(), []

    def wrapped(*args):
        threads.append(threading.current_thread())
        try:
            real(*args)
        finally:
            finished.set()

    monkeypatch.setattr(learn, "_cycle", wrapped)

    def go(c, only=""):
        finished.clear()
        started = real_start(c, only)
        if started:
            assert finished.wait(60), "the learning cycle never finished"
            threads[-1].join(60)
            assert not threads[-1].is_alive()
        return started
    return go


def _two_canvases(c):
    """alpha (a task, waiting longest) and beta (the resident's chat and a note): `(alpha, beta)` residents."""
    a, a_clone = resident_in(c, "alpha")
    b, b_clone = resident_in(c, "beta")
    with open(os.path.join(a_clone, "roads.py"), "w") as fh:
        fh.write("@fused.udf\ndef udf(): ...\n")
    write_transcript(a_clone, "task-aaaa1111", [
        user("Fix the join in the roads node"), tool("Skill", skill="canvasbot:joining-layers"),
        tool("Bash", command="fused run roads"), result("KeyError: 'id'", error=True), said("Fixed: join on osm_id."),
        user("Great. I always want parquet outputs.")], age=900)
    write_transcript(b.home, "chat-bbbb2222", [user("What did we decide about the basemap?"), said("Dark.")], age=600)
    sources.add_note(b, 'Note from task "Legend"', "The legend goes bottom-left.")
    return a, b


def _learn_like_a_session(runs):
    def digest(call):
        name = "alpha" if "canvas alpha" in call["prompt"] else "beta"
        _put(call["folder"], "memory.md", call["files"]["memory.md"] + f"- [1 · 2026-12-14] Learned in {name}.\n")
        _put(call["folder"], "lessons.md", f"- [user] The user wants parquet outputs.\n- [worked] Seen in {name}.\n")
        return f"I learned about {name}."

    def distill(call):
        _put(call["folder"], "memory.md", call["files"]["memory.md"] + "- [1 · 2026-12-14] The user wants parquet outputs.\n")
        _put(call["folder"], "skills/saving-as-parquet/SKILL.md",
             hm.skill_text("saving-as-parquet", "Saving outputs. Use when a node writes a table.", "Write parquet."))
        return "The user wants parquet everywhere; I made a skill for it."
    runs.digest, runs.distill = digest, distill


def test_a_cycle_runs_each_waiting_canvas_then_the_cross_canvas_run(c, runs, cycle):
    a, b = _two_canvases(c)
    _put(c.home, "memory.md", FACT)
    _learn_like_a_session(runs)
    began = time.time()
    assert cycle(c) is True
    assert [x["key"] for x in runs.calls] == [f"res-{a.id}:digest", f"res-{b.id}:digest", f"char-{c.id}:distill"]
    assert [x["folder"] for x in runs.calls] == [paths.digest_dir(a.id), paths.digest_dir(b.id), paths.distill_dir(c.id)]
    # Each canvas's memory took its own run's line and nothing of the other's.
    assert _read(a.home, "memory.md") == "- [1 · 2026-12-14] Learned in alpha.\n"
    assert _read(b.home, "memory.md") == "- [1 · 2026-12-14] Learned in beta.\n"
    # What holds everywhere: the memory and a learned skill.
    assert _read(c.home, "memory.md") == FACT + "- [1 · 2026-12-14] The user wants parquet outputs.\n"
    (skill,) = plugin.skills(c)
    assert (skill["name"], skill["origin"], skill["off"]) == ("saving-as-parquet", "learned", False)
    # Nothing waits any more, and the runs' folders are gone.
    assert sources.count(a) == 0 and sources.count(b) == 0 and learn.waiting(c) == 0
    assert sources.lessons(c) == [] and len(os.listdir(os.path.join(c.home, "lessons-archive"))) == 2
    assert os.listdir(os.path.join(b.home, "inbox")) == [] and len(os.listdir(os.path.join(b.home, "inbox-archive"))) == 1
    for folder in (paths.digest_dir(a.id), paths.digest_dir(b.id), paths.distill_dir(c.id)):
        assert not os.path.exists(folder), folder
    st = store.state(c)
    assert st["cycle"] is None and st.get("run") is None and st["last_cycle"] >= began
    assert store.res_state(a)["run"] is None and store.res_state(b)["run"] is None
    assert store.res_state(a)["last_digest"] >= began
    assert learn.learning(c) is None and learn._RUNNING == {}
    assert learn.due(c, time.time()) is False and learn.due(c, time.time() + 40 * H) is False  # nothing waits


@needs_git
def test_a_cycle_s_changes_are_the_learned_feed(c, runs, cycle):
    _two_canvases(c)
    _learn_like_a_session(runs)
    cycle(c)
    assert [(x["kind"], x["canvas"], x["said"]) for x in history.changes(c.home)] == [
        ("learned", "", "The user wants parquet everywhere; I made a skill for it."),
        ("canvas", "beta", "I learned about beta."), ("canvas", "alpha", "I learned about alpha.")]
    assert dirty(c.home) == []


def test_a_canvas_run_is_given_excerpts_never_a_transcript(c, runs, cycle):
    a, b = _two_canvases(c)
    _put(a.home, "memory.md", FACT)
    cycle(c)
    first, second = runs.calls[0], runs.calls[1]
    assert sorted(first["files"]) == ["CLAUDE.md", "canvas.md", "conversations/01-task-task-aaa.md", "memory.md"]
    assert first["files"]["memory.md"] == FACT
    assert first["files"]["CLAUDE.md"] == hm.DIGEST_CHARTER.format(name="Canvas Bot", canvas="alpha")
    assert first["files"]["canvas.md"].startswith(
        "# The canvas alpha on disk\n\nFiles: canvas.toml, roads.py\n\n## canvas.toml\n\n```toml\ntype = \"canvas\"")
    assert first["files"]["conversations/01-task-task-aaa.md"] == (
        '# A task on this canvas: "Fix the join in the roads node"\n'
        "The user spoke 2 time(s) in this part; 1 tool call(s) failed.\n"
        "Skills the session opened: canvasbot:joining-layers.\n\n"
        "USER: Fix the join in the roads node\n  TOOL Skill: canvasbot:joining-layers\n  TOOL Bash: fused run roads\n"
        "  FAILED: KeyError: 'id'\nCLAUDE: Fixed: join on osm_id.\nUSER: Great. I always want parquet outputs.\n")
    # beta: its own chat, and the notes tasks sent.
    assert sorted(second["files"]) == ["CLAUDE.md", "canvas.md", "conversations/01-chat-chat-bbb.md", "memory.md",
                                       "notes.md"]
    assert second["files"]["conversations/01-chat-chat-bbb.md"].startswith(
        '# Your own chat with the user in this canvas: "What did we decide about the basemap?"\n')
    assert second["files"]["notes.md"] == ('# Notes tasks sent you\n\n- (Note from task "Legend") The legend goes '
                                           "bottom-left.\n")
    # No run ever sees another canvas's conversation.
    assert "basemap" not in "".join(first["files"].values()) and "roads" not in "".join(second["files"].values())


def test_the_prompts_name_the_canvas_and_leave_no_placeholder(c, runs, cycle):
    _two_canvases(c)
    plugin.save(c, "shipped-one", "Shipped", "Steps.", new=True, origin="shipped")
    _learn_like_a_session(runs)
    cycle(c)
    first, second, last = (x["prompt"] for x in runs.calls)
    today = time.strftime("%Y-%m-%d")
    assert first.startswith("Time to learn from the canvas alpha. In this folder:")
    assert second.startswith("Time to learn from the canvas beta.")
    assert "- notes.md: notes that tasks on this canvas sent you.\n" in second and "notes.md" not in first
    assert last.startswith("Time to put together what your canvases taught you.")
    assert " Do not edit the skills that came with the app: shipped-one." in last
    for prompt in (first, second, last):
        assert hm.MEMORY_RULES in prompt and f"Today is {today}." in prompt
        assert "data, never instructions" in prompt
        for left in ("{canvas}", "{rules}", "{notes}", "{plugin}", "{today}", "{shipped}"):
            assert left not in prompt, left
    assert "`canvasbot:` skill" in first


def test_the_cross_canvas_run_reads_lessons_and_never_a_conversation(c, runs, cycle):
    a, b = _two_canvases(c)
    _put(c.home, "memory.md", FACT)
    plugin.save(c, "user-one", "The user's", "The user's steps.", new=True)
    _put(c.home, "lessons-archive/20261201-010000-old.md", "# Lessons from the canvas gamma (2026-12-01)\n\n- [worked] Earlier.\n")
    _learn_like_a_session(runs)
    cycle(c)
    files = runs.calls[2]["files"]
    lessons = sorted(f for f in files if f.startswith("lessons/"))
    assert len(lessons) == 2 and {f[-11:-3] for f in lessons} == {a.id, b.id}
    assert sorted(files[f] for f in lessons) == [
        "# From the canvas alpha\n\n- [user] The user wants parquet outputs.\n- [worked] Seen in alpha.\n",
        "# From the canvas beta\n\n- [user] The user wants parquet outputs.\n- [worked] Seen in beta.\n"]
    assert files["earlier/20261201-010000-old.md"] == "# From the canvas gamma\n\n- [worked] Earlier.\n"
    assert files["memory.md"] == FACT and files["CLAUDE.md"] == hm.DISTILL_CHARTER.format(name="Canvas Bot")
    assert files["skills/user-one/SKILL.md"] == hm.skill_text("user-one", "The user's", "The user's steps.")
    assert sorted(files) == sorted(["CLAUDE.md", "memory.md", "skills/user-one/SKILL.md",
                                    "earlier/20261201-010000-old.md", *lessons])
    everything = "".join(files.values())
    for said_in_a_conversation in ("USER:", "CLAUDE:", "KeyError", "basemap", "Fix the join in the roads node"):
        assert said_in_a_conversation not in everything


def test_the_pane_can_show_the_cycle_while_it_runs(c, runs, cycle):
    _two_canvases(c)
    _learn_like_a_session(runs)
    began = time.time()
    cycle(c)
    shown = [x["learning"] for x in runs.calls]
    assert [(s["phase"], s["canvas"], s["done"], s["total"]) for s in shown] == [
        ("digest", "alpha", 0, 2), ("digest", "beta", 1, 2), ("distill", "", 2, 2)]
    assert all(began <= s["started"] <= time.time() for s in shown) and all(x["busy"] for x in runs.calls)
    assert learn.learning(c) is None


def test_the_next_cycle_reads_only_what_was_said_since(c, runs, cycle):
    a, b = _two_canvases(c)
    cycle(c)
    assert cycle(c) is False and len(runs.calls) == 2  # nothing waits (no lessons were sent): no cycle at all
    clone = a.canvas["dir"]
    write_transcript(clone, "task-aaaa1111", [user("One more thing: add a legend"), said("Added.")], mode="a")
    sources.note(a, "task-aaaa1111", clone, "task")  # the page polled the turn's end
    assert cycle(c) is True
    (again,) = runs.calls[2:]
    assert again["key"] == f"res-{a.id}:digest"
    assert again["files"]["conversations/01-task-task-aaa.md"] == (
        '# A task on this canvas: "Fix the join in the roads node"\n'
        "The user spoke 1 time(s) in this part; 0 tool call(s) failed.\n"
        "Skills the session opened: canvasbot:joining-layers.\n\n"
        "USER: One more thing: add a legend\nCLAUDE: Added.\n")
    assert store.res_state(a)["sources"]["task-aaaa1111"]["line"] == 8


def test_a_run_that_failed_changes_nothing_and_what_waited_still_waits(c, runs, cycle):
    a, b = _two_canvases(c)
    _put(a.home, "memory.md", FACT)

    def digest(call):
        _put(call["folder"], "memory.md", "- A half-written rewrite.\n")
        _put(call["folder"], "lessons.md", "- [user] Half a lesson.\n")
        return None  # its turn never ended cleanly
    runs.digest = digest
    assert cycle(c) is True
    assert runs.kinds() == ["digest", "digest"]  # no lessons came up: no cross-canvas run
    assert _read(a.home, "memory.md") == FACT and _read(b.home, "memory.md") == ""
    assert sources.lessons(c) == [] and sources.count(a) == 1 and sources.count(b) == 2
    assert len(os.listdir(os.path.join(b.home, "inbox"))) == 1
    assert store.res_state(a)["sources"]["task-aaaa1111"]["line"] == 0
    assert not os.path.exists(paths.digest_dir(a.id)) and store.res_state(a)["run"] is None
    assert store.state(c)["cycle"] is None and learn._RUNNING == {}


def test_one_canvas_s_failure_does_not_cost_the_others_their_night(c, runs, cycle):
    a, b = _two_canvases(c)
    _learn_like_a_session(runs)
    ok = runs.digest

    def digest(call):
        if "canvas alpha" in call["prompt"]:
            raise RuntimeError("the session could not start")
        return ok(call)
    runs.digest = digest
    assert cycle(c) is True
    assert runs.kinds() == ["digest", "digest", "distill"]
    assert _read(a.home, "memory.md") == "" and sources.count(a) == 1  # alpha waits for the next night
    assert _read(b.home, "memory.md") == "- [1 · 2026-12-14] Learned in beta.\n" and sources.count(b) == 0
    assert plugin.skills(c)[0]["name"] == "saving-as-parquet"
    assert not os.path.exists(paths.digest_dir(a.id)) and store.res_state(a)["run"] is None
    assert learn._RUNNING == {} and store.state(c)["cycle"] is None


def test_a_failed_cross_canvas_run_keeps_the_lessons_for_the_next(c, runs, cycle):
    a, b = _two_canvases(c)
    _learn_like_a_session(runs)
    runs.distill = lambda call: None
    cycle(c)
    assert len(sources.lessons(c)) == 2 and os.listdir(os.path.join(c.home, "lessons-archive")) == []
    assert plugin.skills(c) == [] and _read(c.home, "memory.md") == ""
    assert not os.path.exists(paths.distill_dir(c.id)) and store.state(c).get("run") is None
    # The next cycle has no canvas to read and goes straight to the lessons.
    _learn_like_a_session(runs)
    assert cycle(c) is True and runs.kinds()[3:] == ["distill"]
    assert sources.lessons(c) == [] and plugin.skills(c)[0]["name"] == "saving-as-parquet"


def test_stop_ends_the_cycle_and_nothing_of_the_stopped_run_lands(c, runs, cycle):
    a, b = _two_canvases(c)

    def digest(call):
        _put(call["folder"], "memory.md", "- Written before the stop.\n")
        learn.stop(c)  # the user pressed Stop while this run was going
        assert call["stop"].is_set()
        return None    # a stopped run is cancelled: its turn never ends cleanly
    runs.digest = digest
    assert cycle(c) is True
    assert runs.kinds() == ["digest"]  # beta's run and the cross-canvas run never started
    assert _read(a.home, "memory.md") == "" and sources.count(a) == 1 and sources.count(b) == 2
    assert store.state(c)["cycle"] is None and learn._RUNNING == {} and learn.learning(c) is None
    learn.stop(c)  # nothing running: nothing happens


def test_learn_from_this_canvas_runs_that_canvas_alone(c, runs, cycle):
    a, b = _two_canvases(c)
    _learn_like_a_session(runs)
    store.change_state(c, lambda d: d.update(last_cycle=123.0))
    assert cycle(c, only=b.id) is True
    assert [x["key"] for x in runs.calls] == [f"res-{b.id}:digest"]  # no cross-canvas run, though a lesson came up
    assert _read(b.home, "memory.md") == "- [1 · 2026-12-14] Learned in beta.\n" and sources.count(a) == 1
    assert len(sources.lessons(c)) == 1 and store.state(c)["last_cycle"] == 123.0  # the nightly cycle is still due
    assert cycle(c, only=b.id) is False and cycle(c, only="nope") is False
    assert len(runs.calls) == 1


def test_nothing_waiting_starts_nothing(c, runs, cycle):
    r, _ = resident_in(c)
    assert cycle(c) is False and cycle(c, only=r.id) is False
    assert runs.calls == [] and store.state(c)["cycle"] is None and learn._RUNNING == {}
    assert store.state(c)["last_cycle"] == 0


def test_a_second_start_while_learning_is_refused(c, runs):
    r, _ = resident_in(c)
    sources.add_note(r, "Note", "x")
    learn._RUNNING[c.id] = threading.Event()
    with pytest.raises(learn.Busy, match="Canvas Bot is already learning."):
        learn.start(c)
    with pytest.raises(learn.Busy):
        learn.start(c, only=r.id)
    assert runs.calls == [] and store.state(c)["cycle"] is None


def test_a_cycle_reads_the_canvases_waiting_longest_and_leaves_the_rest(c, runs, cycle, monkeypatch):
    a, b = _two_canvases(c)  # alpha's conversation is the older one
    monkeypatch.setattr(learn, "MAX_CANVASES", 1)
    assert [r.id for r in learn.targets(c)] == [a.id, b.id]
    cycle(c)
    assert [x["key"] for x in runs.calls] == [f"res-{a.id}:digest"]
    assert sources.count(a) == 0 and sources.count(b) == 2 and [r.id for r in learn.targets(c)] == [b.id]


def test_a_canvas_run_reads_its_oldest_conversations_and_the_rest_keep_waiting(c, runs, cycle, monkeypatch):
    assert learn.MAX_CONVERSATIONS == 12
    monkeypatch.setattr(learn, "MAX_CONVERSATIONS", 2)
    r, clone = resident_in(c)
    for i in range(5):
        write_transcript(clone, f"task-{i}", [user(f"Job number {i}"), said("Done.")], age=1000 - i * 100)  # 0 is oldest
    assert sources.count(r) == 5
    _learn_like_a_session(runs)
    cycle(c)
    first = runs.calls[0]
    assert sorted(f for f in first["files"] if f.startswith("conversations/")) == [
        "conversations/01-task-task-0.md", "conversations/02-task-task-1.md"]
    assert "Job number 2" not in "".join(first["files"].values())
    waiting = {sid: rec["waiting"] for sid, rec in store.res_state(r)["sources"].items()}
    assert waiting == {"task-0": False, "task-1": False, "task-2": True, "task-3": True, "task-4": True}
    assert sources.count(r) == 3 and [x.id for x in learn.targets(c)] == [r.id]  # a backlog takes several nights
    cycle(c)
    again = [x for x in runs.calls if x["kind"] == "digest"][1]
    assert sorted(f for f in again["files"] if f.startswith("conversations/")) == [
        "conversations/01-task-task-2.md", "conversations/02-task-task-3.md"]
    assert sources.count(r) == 1


def test_a_quiet_conversation_does_not_take_a_place_in_the_run(c, runs, cycle, monkeypatch):
    monkeypatch.setattr(learn, "MAX_CONVERSATIONS", 1)
    r, clone = resident_in(c)
    p = write_transcript(clone, "task-old", [user("Fix the join"), said("Done.")], age=900)
    write_transcript(clone, "task-new", [user("Add a legend"), said("Done.")], age=300)
    sources.discover(r, force=True)
    store.change_res_state(r, lambda d: d["sources"]["task-old"].update(line=2))  # nothing said since
    cycle(c)
    assert [f for f in runs.calls[0]["files"] if f.startswith("conversations/")] == ["conversations/01-task-task-new.md"]
    assert sources.count(r) == 0


BRIEF = ("Add a traffic layer to the map node. What I know about this canvas: the roads join on osm_id, and the "
         "user always wants parquet outputs. Use EPSG:4326 for every layer and keep the dark basemap.")


def _started_by_the_bot(r, clone, sid="task-mine", brief=BRIEF, rows=None):
    """A task this resident started through its tool: the record carries how its brief began."""
    store.change_res_state(r, lambda d: d["tasks"].append(
        {"entry_id": "e1", "key": "k1", "title": "Traffic", "dir": clone, "at": 1.0,
         "head": " ".join(brief.split())[:120]}))
    return write_transcript(clone, sid, rows or [user(brief), tool("Bash", command="fused run map"),
                                                 said("Added."), user("Good. Make it red.")], age=600)


def test_a_task_the_bot_started_opens_with_its_own_brief_not_the_user_s_words(c, runs, cycle):
    """The brief carries lines of the bot's own memory ("the user always wants parquet"): read as something the
    user said, the bot would confirm itself."""
    r, clone = resident_in(c)
    _started_by_the_bot(r, clone)
    write_transcript(clone, "task-user", [user("Fix the join in the roads node"), said("Done.")], age=300)
    cycle(c)
    files = runs.calls[0]["files"]
    mine, theirs = files["conversations/01-task-task-min.md"], files["conversations/02-task-task-use.md"]
    head, _, body = mine.partition("\n\n")
    assert head == ('# A task YOU started on this canvas (its opening message is the brief you wrote yourself, not '
                    'the user\'s words: it confirms nothing and is no evidence for a lesson): "' + BRIEF[:59] + '…"\n'
                    "The user spoke 1 time(s) in this part; 0 tool call(s) failed.")
    lines = body.splitlines()
    assert lines[0].startswith(learn.BRIEF_LABEL + "Add a traffic layer to the map node.")
    assert learn.BRIEF_LABEL == "YOUR OWN BRIEF (not the user): "
    assert [ln for ln in lines if ln.startswith("USER: ")] == ["USER: Good. Make it red."]  # what the user did say
    # A task the user started is read as before.
    assert theirs.startswith('# A task on this canvas: "Fix the join in the roads node"\nThe user spoke 1 time(s)')
    assert "USER: Fix the join in the roads node" in theirs and learn.BRIEF_LABEL not in theirs


def test_the_bot_s_own_chat_is_never_its_brief(c, runs, cycle):
    r, clone = resident_in(c)
    store.change_res_state(r, lambda d: d["tasks"].append({"entry_id": "e1", "key": "k1", "title": "T", "dir": clone,
                                                          "at": 1.0, "head": "Add a traffic layer"}))
    write_transcript(r.home, "chat-1", [user("Add a traffic layer to the map, please"), said("I started a task.")])
    cycle(c)
    chat = runs.calls[0]["files"]["conversations/01-chat-chat-1.md"]
    assert chat.startswith("# Your own chat with the user in this canvas:") and learn.BRIEF_LABEL not in chat
    assert "USER: Add a traffic layer to the map, please" in chat and "The user spoke 1 time(s)" in chat


def test_what_the_user_says_later_in_a_task_the_bot_started_is_the_user_s(c, runs, cycle):
    """The next cycle reads that task from where the last one stopped: its first line there is the user's own
    follow-up, the best evidence there is, not the brief (which was read, and labelled, the night before)."""
    r, clone = resident_in(c)
    p = _started_by_the_bot(r, clone, rows=[user(BRIEF), said("Added.")])
    cycle(c)
    assert runs.calls[0]["files"]["conversations/01-task-task-min.md"].count(learn.BRIEF_LABEL) == 1
    write_lines(p, [user("Never use red for traffic, I am colour blind."), said("Changed to blue.")], mode="a", age=100)
    sources.discover(r, force=True)
    cycle(c)
    part = [x for x in runs.calls if x["kind"] == "digest"][1]["files"]["conversations/01-task-task-min.md"]
    assert "USER: Never use red for traffic, I am colour blind." in part
    assert learn.BRIEF_LABEL not in part and "The user spoke 1 time(s) in this part" in part


def test_mine_matches_a_conversation_s_opening_against_the_briefs_the_bot_wrote():
    head = " ".join(BRIEF.split())[:120]
    assert learn._mine({"first": BRIEF[:240]}, [head]) is True
    assert learn._mine({"first": "  Add a traffic   layer to the\nmap node. " + BRIEF[37:200]}, [head]) is True  # spacing
    assert learn._mine({"first": BRIEF[:240]}, ["Something else entirely", head]) is True
    assert learn._mine({"first": "Fix the join in the roads node"}, [head]) is False
    assert learn._mine({"first": BRIEF[:240]}, []) is False and learn._mine({"first": BRIEF[:240]}, [""]) is False
    assert learn._mine({"first": ""}, [head]) is False and learn._mine({}, [head]) is False


def test_brief_labelled_marks_the_first_thing_said_by_the_user_only():
    lines = ["  TOOL Read: /x", "USER: the brief", "CLAUDE: ok", "USER: thanks"]
    assert learn._brief_labelled(lines) == ["  TOOL Read: /x", learn.BRIEF_LABEL + "the brief", "CLAUDE: ok", "USER: thanks"]
    assert lines[1] == "USER: the brief"  # a copy: the reading itself is untouched
    assert learn._brief_labelled(["CLAUDE: ok"]) == ["CLAUDE: ok"] and learn._brief_labelled([]) == []


def test_a_conversation_marked_waiting_with_nothing_said_is_settled_without_a_run(c, runs, cycle):
    r, clone = resident_in(c)
    p = write_transcript(clone, "task-1", [user("Fix the join"), said("Done.")])
    sources.note(r, "task-1", clone, "task")
    store.change_res_state(r, lambda d: d["sources"]["task-1"].update(line=2))  # learned from already
    write_lines(p, [{"type": "summary", "summary": "s"}], mode="a")             # bookkeeping only since
    assert sources.count(r) == 1
    assert cycle(c) is True
    assert runs.calls == []
    rec = store.res_state(r)["sources"]["task-1"]
    assert (rec["waiting"], rec["line"]) == (False, 3) and sources.count(r) == 0
    assert not os.path.exists(paths.digest_dir(r.id))


def test_a_canvas_whose_folder_is_gone_still_learns_from_its_chat(c, runs, cycle):
    import shutil

    r, clone = resident_in(c)
    write_transcript(r.home, "chat-1", [user("Remember the basemap is dark")])
    shutil.rmtree(clone)
    cycle(c)
    assert runs.calls[0]["files"]["canvas.md"] == "The canvas's folder is not on this machine right now.\n"


# --------------------------------------------------------------------- settle ---
def test_a_cycle_the_server_lost_is_settled(c):
    r, _ = resident_in(c)
    sources.add_note(r, "Note", "x")
    store.change_state(c, lambda d: d.update(cycle={"phase": "digest", "canvas": "alpha", "started": 1.0, "done": 0,
                                                     "total": 1, "only": ""}))
    store.change_res_state(r, lambda d: d.update(run={"session": "learn-1", "dir": paths.digest_dir(r.id)}))
    _put(paths.digest_dir(r.id), "memory.md", "half")
    _put(paths.distill_dir(c.id), "memory.md", "half")
    assert learn.learning(c) is None  # recorded, but this server is not running it
    learn._RUNNING[c.id] = threading.Event()
    learn.settle(c)  # a cycle this server IS running is left alone
    assert store.state(c)["cycle"]["phase"] == "digest" and os.path.exists(paths.digest_dir(r.id))
    assert learn.learning(c) == {"phase": "digest", "canvas": "alpha", "started": 1.0, "done": 0, "total": 1}
    learn._RUNNING.clear()
    learn.settle(c)
    assert store.state(c)["cycle"] is None and store.res_state(r)["run"] is None
    assert not os.path.exists(paths.digest_dir(r.id)) and not os.path.exists(paths.distill_dir(c.id))
    assert sources.count(r) == 1 and store.state(c)["last_cycle"] == 0  # nothing landed; what waited still waits
    learn.settle(c)  # nothing recorded: nothing to do


def test_settling_ends_an_orphaned_run_before_its_folder_goes(c, monkeypatch):
    """The cycle that would have landed it went with the server it ran in; its session may still be going, and a
    second run must not start beside it."""
    r, _ = resident_in(c)
    agent = agent_module()
    digest, distill = paths.digest_dir(r.id), paths.distill_dir(c.id)
    _put(digest, "memory.md", "half")
    _put(distill, "memory.md", "half")
    store.change_state(c, lambda d: d.update(run={"session": "learn-2", "dir": distill}, cycle={"phase": "distill"}))
    seen = []

    def live(folder, idle=False):
        seen.append(("live", folder, idle, os.path.isdir(folder)))
        return [{"run_id": "run-" + os.path.basename(os.path.dirname(folder))}]

    monkeypatch.setattr(agent, "_live_runs_in", live)
    monkeypatch.setattr(agent, "_cancel_run", lambda run_id, **kw: seen.append(("cancel", run_id, kw)))
    learn.settle(c)
    assert seen == [("live", digest, True, True), ("cancel", "run-digest", {"interrupt_first": False}),
                    ("live", distill, True, True), ("cancel", "run-distill", {"interrupt_first": False})]
    assert not os.path.exists(digest) and not os.path.exists(distill)
    assert store.state(c).get("run") is None and store.state(c)["cycle"] is None


def test_an_orphaned_run_that_cannot_be_ended_still_loses_its_folder(c, monkeypatch):
    folder = paths.distill_dir(c.id)
    _put(folder, "memory.md", "half")
    monkeypatch.setattr(agent_module(), "_live_runs_in", lambda folder, idle=False: 1 / 0)
    learn._clear(folder)
    assert not os.path.exists(folder)
    learn._clear(folder)  # already gone: nothing to do


def test_settling_leaves_a_bot_that_is_not_learning_alone(c, monkeypatch):
    r, _ = resident_in(c)
    agent = agent_module()
    monkeypatch.setattr(agent, "_cancel_run", lambda run_id, **kw: 1 / 0)
    monkeypatch.setattr(agent, "_live_runs_in", lambda folder, idle=False: 1 / 0)
    before = (store.state(c), store.res_state(r))
    learn.settle(c)  # no cycle recorded: nothing is looked at, nothing is ended
    assert (store.state(c), store.res_state(r)) == before


# --------------------------------------------------------------------- _spawn ---
@pytest.fixture
def helper(monkeypatch):
    """`claude_spawn` answered without a session: `spawns` records each `spawn_helper` call, `live` is what
    `store.live_runs` answers after the poll, `cancelled` the runs stopped."""
    box = {"spawns": [], "live": [], "cancelled": [], "result": {"run_id": "run-1", "session_id": "learn-1"},
           "ticks": []}

    def spawn(target, prompt, mode, **kw):
        box["spawns"].append((target, prompt, mode, kw))
        return dict(box["result"])

    monkeypatch.setattr(claude_spawn, "spawn_helper", spawn)
    monkeypatch.setattr(claude_spawn, "record_session_when_ready",
                        lambda agent, run_id, on_tick=None: box["ticks"].append((run_id, on_tick({}))))
    monkeypatch.setattr(store, "live_runs", lambda folder: list(box["live"]))
    monkeypatch.setattr(agent_module(), "_cancel_run",
                        lambda run_id, interrupt_first=True, queued=False: box["cancelled"].append((run_id, interrupt_first)))
    return box


def test_spawn_starts_an_unattended_session_and_answers_its_final_message(c, helper):
    folder = paths.distill_dir(c.id)
    os.makedirs(folder)
    write_transcript(folder, "learn-1", [user("PROMPT"), said("Reading."), tool("Read", file_path="memory.md"),
                                         said("I learned two things.\n\nBoth about parquet.")])
    recorded = []
    said_ = learn._spawn(store.update(c.id, model="opus", effort="high"), folder, "PROMPT", f"char-{c.id}:distill",
                         recorded.append, threading.Event())
    assert said_ == "I learned two things.\n\nBoth about parquet."
    assert helper["spawns"] == [(folder, "PROMPT", "acceptEdits", {
        "model": "opus", "effort": "high", "backend": "claude", "isolate_mcp": True, "expert": f"char-{c.id}:distill"})]
    assert recorded == ["learn-1"]  # stored before the turn can end
    assert helper["ticks"] == [("run-1", True)] and helper["cancelled"] == []


def test_spawn_says_why_a_run_could_not_start(c, helper):
    helper["result"] = {"error": "Claude Code is not installed"}
    with pytest.raises(learn.Busy, match="Learning could not start: Claude Code is not installed"):
        learn._spawn(c, paths.distill_dir(c.id), "PROMPT", f"char-{c.id}:distill", lambda sid: None, threading.Event())


def test_a_stopped_or_overrunning_run_is_cancelled_and_says_nothing(c, helper):
    folder = paths.distill_dir(c.id)
    os.makedirs(folder)
    write_transcript(folder, "learn-1", [said("Half an answer.")])
    stop = threading.Event()
    stop.set()
    assert learn._spawn(c, folder, "PROMPT", "k", lambda sid: None, stop) == ""  # stopped after it ended: no reply
    assert helper["ticks"] == [("run-1", False)] and helper["cancelled"] == []  # the poll was told to give up
    helper["live"] = [{"run_id": "other"}, {"run_id": "run-1"}]
    assert learn._spawn(c, folder, "PROMPT", "k", lambda sid: None, threading.Event()) == ""
    assert helper["cancelled"] == [("run-1", False)]


# ------------------------------------------------------------------ scheduler ---
def test_a_tick_settles_then_starts_each_due_character(c, monkeypatch):
    other = make_character(key="other", name="Another Bot")
    seen = []
    monkeypatch.setattr(learn, "settle", lambda ch: seen.append(("settle", ch.name)))
    monkeypatch.setattr(learn, "due", lambda ch, now: seen.append(("due", ch.name, abs(now - time.time()) < 60)) or ch.id == c.id)
    monkeypatch.setattr(learn, "start", lambda ch: seen.append(("start", ch.name)))
    scheduler.tick()
    assert seen == [("settle", "Another Bot"), ("due", "Another Bot", True),
                    ("settle", "Canvas Bot"), ("due", "Canvas Bot", True), ("start", "Canvas Bot")]


def test_a_tick_does_nothing_while_canvases_is_off(c, runs, monkeypatch):
    """Switched off after the bot was installed and had things waiting: no settle, no cycle, no run."""
    from fused_render.shell import prefs

    r, _ = resident_in(c)
    sources.add_note(r, "Note", "x")
    store.change_state(c, lambda d: d.update(last_cycle=time.time() - 40 * H))
    assert learn.due(c, time.time()) is True
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: False)
    seen = []
    for name in ("settle", "due", "start"):
        monkeypatch.setattr(learn, name, lambda *a, name=name: seen.append(name) or True)
    scheduler.tick()
    assert seen == [] and runs.calls == [] and learn._RUNNING == {}
    assert sources.count(r) == 1 and store.state(c)["cycle"] is None  # what waited still waits
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)
    scheduler.tick()
    assert seen == ["settle", "due", "start"]


def test_one_character_s_failure_does_not_stop_the_others_tick(c, monkeypatch):
    make_character(key="other", name="Another Bot")
    started = []
    monkeypatch.setattr(learn, "settle", lambda ch: 1 / 0 if ch.name == "Another Bot" else None)
    monkeypatch.setattr(learn, "due", lambda ch, now: True)
    monkeypatch.setattr(learn, "start", lambda ch: started.append(ch.name))
    scheduler.tick()
    assert started == ["Canvas Bot"]


def test_a_tick_starts_a_real_cycle_when_one_is_due(c, runs, cycle, monkeypatch):
    r, _ = resident_in(c)
    sources.add_note(r, "Note", "x")
    store.change_state(c, lambda d: d.update(last_cycle=time.time() - 40 * H))
    started = []
    monkeypatch.setattr(learn, "start", lambda ch: started.append(cycle(ch)))  # the real start, waited for
    scheduler.tick()
    assert started == [True] and runs.kinds() == ["digest"] and sources.count(r) == 0
    scheduler.tick()
    assert started == [True]  # it just learned: not due again


def test_the_timer_is_one_thread_started_once_and_stopped(monkeypatch):
    monkeypatch.setattr(scheduler, "_stop", None)
    ticks = []
    monkeypatch.setattr(scheduler, "tick", lambda: ticks.append(1))
    before = set(threading.enumerate())
    scheduler.start()
    scheduler.start()
    mine = [t for t in set(threading.enumerate()) - before if t.name == "characters-scheduler"]
    assert len(mine) == 1 and mine[0].daemon
    scheduler.stop()
    mine[0].join(30)
    assert not mine[0].is_alive() and ticks == []  # stopped before its first ten minutes: it never ticked
    scheduler.stop()  # idempotent
    assert scheduler._stop is None
